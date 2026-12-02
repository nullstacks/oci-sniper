/**
 * OCI Always Free ARM instance sniper — Cloudflare Worker.
 *
 * Oracle's Always Free A1 capacity (VM.Standard.A1.Flex) is frequently
 * exhausted in busy regions, so a console click usually fails with
 * "Out of capacity for shape". This Worker runs on a Cron Trigger, makes a
 * single launch attempt per invocation, and notifies you the moment one
 * succeeds.
 *
 * Design notes
 * ------------
 * - One launch call per invocation. OCI throttles `launch_instance` per tenant
 *   and returns 429 for a second call in quick succession, so an in-run retry
 *   loop wastes 40-60% of its attempts. Spacing attempts across invocations
 *   keeps every call useful.
 * - Sizes rotate across invocations rather than being tried in sequence, for
 *   the same reason. The full allowance is attempted more often than the
 *   fallback, since it needs more contiguous capacity and is the better result.
 * - All account-specific values come from environment variables. Nothing is
 *   baked into the source, so this repository is safe to host publicly.
 * - Idempotent: an existing instance short-circuits the run, so the schedule
 *   can be left enabled after success without cost.
 */

import { ociFetch } from "./oci.js";
import {
  findExistingInstance,
  findPublicIp,
  resolveAvailabilityDomains,
  resolveImage,
  resolveSubnet,
} from "./oci-resources.js";
import { notify, redact } from "./notify.js";

const DEFAULT_SHAPE = "VM.Standard.A1.Flex";
const DEFAULT_SIZES = "2:12,1:6";

/** Cold-start cache: resource discovery is stable for the life of an isolate. */
const discoveryCache = new Map();

function log(message) {
  const stamp = new Date().toISOString();
  console.log(`[${stamp}] ${redact(message)}`);
}

/**
 * Parse "2:12,1:6" into ordered sizes.
 * Index 0 is the primary; later entries are fallbacks.
 */
function parseSizes(spec) {
  const sizes = spec
    .split(",")
    .map((part) => part.trim())
    .filter(Boolean)
    .map((part) => {
      const [ocpus, memory] = part.split(":").map(Number);
      if (
        !Number.isFinite(ocpus) ||
        !Number.isFinite(memory) ||
        ocpus <= 0 ||
        memory <= 0
      ) {
        throw new Error(`Invalid size "${part}" in OCI_SIZES (expected OCPU:GB, e.g. 2:12)`);
      }
      return { ocpus, memory };
    });

  if (sizes.length === 0) {
    throw new Error("OCI_SIZES is empty");
  }

  return sizes;
}

/**
 * Weighted rotation: the primary size runs on most invocations, and the
 * remaining sizes share the rest. With the default "2:12,1:6" the fallback
 * runs roughly one invocation in three.
 */
function pickSize(sizes, now) {
  if (sizes.length === 1) return sizes[0];

  const slots = sizes.length + 1;
  const slot = Math.floor(now.getUTCMinutes()) % slots;
  return slot === 0 ? sizes[1] : sizes[0];
}

function buildClients(env, region) {
  const identityHost = `identity.${region}.oci.oraclecloud.com`;
  const iaasHost = `iaas.${region}.oci.oraclecloud.com`;

  const auth = {
    user: env.OCI_USER_OCID,
    tenancy: env.OCI_TENANCY_OCID,
    fingerprint: env.OCI_FINGERPRINT,
    privateKey: env.OCI_PRIVATE_KEY,
  };

  const call = (host) => (method, path, body) =>
    ociFetch({ method, host, path, body, auth });

  return {
    auth,
    identity: call(identityHost),
    compute: call(iaasHost),
    network: call(iaasHost),
  };
}

function validate(env) {
  const required = [
    "OCI_USER_OCID",
    "OCI_TENANCY_OCID",
    "OCI_FINGERPRINT",
    "OCI_PRIVATE_KEY",
    "OCI_REGION",
    "SSH_PUBLIC_KEY",
  ];

  const missing = required.filter((key) => !env[key]);
  if (missing.length > 0) {
    throw new Error(`Missing required configuration: ${missing.join(", ")}`);
  }

  if (!env.SSH_PUBLIC_KEY.trim().startsWith("ssh-")) {
    throw new Error(
      "SSH_PUBLIC_KEY must be a public key starting with 'ssh-'. " +
        "This looks like a private key, which must never be uploaded.",
    );
  }

  // BOOT_VOLUME_GB feeds Number(...) straight into the launch body: a
  // non-numeric value becomes NaN, which JSON.stringify turns into null,
  // and OCI answers with an opaque 400. Fail fast with a clear message.
  const bootVolumeGb = Number(env.BOOT_VOLUME_GB || 50);
  if (!Number.isInteger(bootVolumeGb) || bootVolumeGb < 50) {
    throw new Error("BOOT_VOLUME_GB must be an integer of at least 50");
  }
}

/** Resolve AD, subnet and image once per isolate, keyed by configuration. */
async function discover(env, clients, shape) {
  const cacheKey = [
    env.OCI_REGION,
    env.OCI_TENANCY_OCID,
    shape,
    env.OCI_OS_NAME ?? "Canonical Ubuntu",
    env.OCI_OS_VERSION ?? "22.04",
  ].join("|");

  const cached = discoveryCache.get(cacheKey);
  if (cached) return cached;

  const compartmentId = env.OCI_COMPARTMENT_OCID || env.OCI_TENANCY_OCID;

  const availabilityDomains =
    env.OCI_AVAILABILITY_DOMAIN
      ? [env.OCI_AVAILABILITY_DOMAIN]
      : await resolveAvailabilityDomains(clients, env.OCI_TENANCY_OCID);

  const subnetId = env.OCI_SUBNET_OCID || (await resolveSubnet(clients, compartmentId));

  const imageId =
    env.OCI_IMAGE_ID ||
    (await resolveImage(
      clients,
      compartmentId,
      shape,
      env.OCI_OS_NAME ?? "Canonical Ubuntu",
      env.OCI_OS_VERSION ?? "22.04",
    ));

  const discovery = { availabilityDomains, subnetId, imageId };
  discoveryCache.set(cacheKey, discovery);

  log(
    `Discovered: ${availabilityDomains.length} AD(s), subnet and image resolved`,
  );

  return discovery;
}

async function launch(env, clients, { shape, size, discovery, availabilityDomain }) {
  const body = JSON.stringify({
    compartmentId: env.OCI_COMPARTMENT_OCID || env.OCI_TENANCY_OCID,
    availabilityDomain,
    displayName: env.DISPLAY_NAME || "free-arm-server",
    shape,
    shapeConfig: { ocpus: size.ocpus, memoryInGBs: size.memory },
    sourceDetails: {
      sourceType: "image",
      imageId: discovery.imageId,
      bootVolumeSizeInGBs: Number(env.BOOT_VOLUME_GB || 50),
    },
    createVnicDetails: {
      subnetId: discovery.subnetId,
      assignPublicIp: true,
    },
    metadata: { ssh_authorized_keys: env.SSH_PUBLIC_KEY },
  });

  return clients.compute("POST", "/20160918/instances", body);
}

const sizeLabel = (size) => `${size.ocpus} OCPU/${size.memory} GB`;

/**
 * One attempt. Returns a small result object; throws only on misconfiguration.
 */
export async function run(env, options = {}) {
  validate(env);

  const region = env.OCI_REGION;
  const shape = env.OCI_SHAPE || DEFAULT_SHAPE;
  const sizes = parseSizes(env.OCI_SIZES || DEFAULT_SIZES);
  const compartmentId = env.OCI_COMPARTMENT_OCID || env.OCI_TENANCY_OCID;

  const clients = buildClients(env, region);
  const displayName = env.DISPLAY_NAME || "free-arm-server";

  const existing = await findExistingInstance(clients, compartmentId, displayName);
  if (existing) {
    log(`Instance "${displayName}" already ${existing.lifecycleState}; nothing to do.`);
    return { ok: true, outcome: "exists", state: existing.lifecycleState };
  }

  const discovery = await discover(env, clients, shape);

  // Rotate the availability domain too: a full AD may free up next minute.
  const adIndex =
    Math.floor((options.now ?? new Date()).getUTCMinutes()) % discovery.availabilityDomains.length;
  const availabilityDomain = discovery.availabilityDomains[adIndex];

  const size = options.forceSize ?? pickSize(sizes, options.now ?? new Date());
  const label = sizeLabel(size);

  const response = await launch(env, clients, { shape, size, discovery, availabilityDomain });

  if (response.status === 200 || response.status === 201) {
    const instance = response.json;
    log(`Launch accepted: ${label} in ${availabilityDomain}.`);

    const publicIp = await findPublicIp(clients, compartmentId, instance.id);
    const isPrimary = size === sizes[0];

    await notify(
      env,
      `Oracle instance created (${label})`,
      [
        `Name:      ${instance.displayName}`,
        `Shape:     ${instance.shape} — ${label}`,
        `State:     ${instance.lifecycleState}`,
        `Region:    ${region}`,
        `AD:        ${instance.availabilityDomain}`,
        `Public IP: ${publicIp ?? "(pending — check the console)"}`,
        `OCID:      ${instance.id}`,
        "",
        isPrimary
          ? "This is the full Always Free allowance."
          : "Fallback size was used because the primary size had no capacity.",
        "",
        "Connect with the matching private key:",
        `  ssh -i <your-private-key> ubuntu@${publicIp ?? "<ip>"}`,
      ].join("\n"),
      log,
    );

    return { ok: true, outcome: "created", size: label, publicIp };
  }

  const message = response.json?.message ?? response.text ?? "";
  const code = response.json?.code ?? "";

  if (/capacity/i.test(message) || code === "OutOfCapacity") {
    log(`${label} in ${availabilityDomain}: no capacity; next run will retry.`);
    return { ok: true, outcome: "capacity", size: label };
  }

  if (response.status === 429) {
    log(`${label}: rate limited by OCI (429); next run will retry.`);
    return { ok: true, outcome: "throttled", size: label };
  }

  if (code === "LimitExceeded") {
    log("LimitExceeded: the Always Free A1 quota is already in use.");
    await notify(
      env,
      "Sniper stopped: service limit exceeded",
      `Every size was refused with a limit error.\n\n${message}\n\n` +
        "An A1 instance likely already exists in this tenancy.",
      log,
    );
    return { ok: false, outcome: "limit", size: label };
  }

  log(`Unexpected response ${response.status} ${code}: ${message}`);
  await notify(
    env,
    "Sniper error",
    `HTTP ${response.status} ${code}\n\n${message}`,
    log,
  );
  return { ok: false, outcome: "error", size: label, status: response.status };
}

export default {
  async scheduled(_controller, env, ctx) {
    ctx.waitUntil(
      run(env).catch((error) => {
        log(`Run failed: ${error.message}`);
      }),
    );
  },

  /**
   * Manual invocation, useful for verification:
   *   GET /            run once, size chosen by rotation
   *   GET /?size=2x12  force a specific size
   *   GET /health      liveness probe
   */
  async fetch(request, env) {
    const url = new URL(request.url);

    if (url.pathname === "/health") {
      return Response.json({ ok: true, service: "oci-sniper" });
    }

    const force = url.searchParams.get("size");
    let forceSize;

    if (force) {
      const [ocpus, memory] = force.split("x").map(Number);
      if (!Number.isFinite(ocpus) || !Number.isFinite(memory)) {
        return Response.json(
          { ok: false, error: "size must look like 2x12" },
          { status: 400 },
        );
      }
      forceSize = { ocpus, memory };
    }

    try {
      const result = await run(env, { forceSize });
      return Response.json(result);
    } catch (error) {
      return Response.json({ ok: false, error: error.message }, { status: 500 });
    }
  },
};
