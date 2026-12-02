/**
 * Discovery of the resources required to launch an A1 instance.
 *
 * Nothing here is hardcoded: the availability domain, public subnet, and image
 * are resolved from the tenancy on every cold start, then cached per isolate.
 */

import { ociFetch } from "./oci.js";

/**
 * Find the newest ARM-compatible image for a given OS family.
 *
 * @param {{compute: Function}} clients
 * @param {string} compartmentId
 * @param {string} shape
 * @param {string} osName
 * @param {string} osVersion
 * @returns {Promise<string>} Image OCID.
 */
export async function resolveImage(clients, compartmentId, shape, osName, osVersion) {
  const query = new URLSearchParams({
    compartmentId,
    operatingSystem: osName,
    operatingSystemVersion: osVersion,
    shape,
    sortBy: "TIMECREATED",
    sortOrder: "DESC",
  });

  const res = await clients.compute("GET", `/20160918/images?${query}`);

  if (res.status !== 200 || !Array.isArray(res.json) || res.json.length === 0) {
    throw new Error(
      `No image found for ${osName} ${osVersion} on ${shape}. ` +
        `Set OCI_IMAGE_ID explicitly to override discovery.`,
    );
  }

  // Prefer the standard image over minimal/GPU variants, which lack tooling.
  const preferred = res.json.filter(
    (image) =>
      !/minimal|gpu/i.test(image.displayName ?? "") &&
      image.lifecycleState === "AVAILABLE",
  );

  // Fall back to any AVAILABLE image rather than the newest one, which may
  // be CREATING or SUPERSEDED -- launching with such an image always fails.
  const chosen =
    preferred[0] ?? res.json.find((image) => image.lifecycleState === "AVAILABLE");

  if (!chosen) {
    throw new Error(
      `No AVAILABLE image found for ${osName} ${osVersion} on ${shape}. ` +
        `Set OCI_IMAGE_ID explicitly to override discovery.`,
    );
  }

  return chosen.id;
}

/**
 * Find a public subnet whose route table reaches the internet.
 *
 * A subnet flagged "public" is still unreachable without an internet gateway,
 * so the route table is inspected rather than assumed.
 *
 * @returns {Promise<string>} Subnet OCID.
 */
export async function resolveSubnet(clients, compartmentId) {
  const res = await clients.network(
    "GET",
    `/20160918/subnets?compartmentId=${encodeURIComponent(compartmentId)}&lifecycleState=AVAILABLE`,
  );

  if (res.status !== 200 || !Array.isArray(res.json) || res.json.length === 0) {
    throw new Error(
      "No available subnet found. Create one with the VCN wizard " +
        "(\"Create VCN with Internet Connectivity\"), or set OCI_SUBNET_ID.",
    );
  }

  const candidates = res.json.filter((subnet) => !subnet.prohibitPublicIpOnVnic);

  for (const subnet of candidates) {
    if (await hasInternetGateway(clients, subnet.routeTableId)) {
      return subnet.id;
    }
  }

  throw new Error(
    "Found public subnets but none route 0.0.0.0/0 to an internet gateway. " +
      "Attach an internet gateway to the subnet's route table.",
  );
}

async function hasInternetGateway(clients, routeTableId) {
  if (!routeTableId) return false;

  const res = await clients.network("GET", `/20160918/routeTables/${routeTableId}`);
  if (res.status !== 200) return false;

  const rules = res.json?.routeRules ?? [];
  return rules.some(
    (rule) =>
      rule.destination === "0.0.0.0/0" &&
      typeof rule.networkEntityId === "string" &&
      rule.networkEntityId.startsWith("ocid1.internetgateway"),
  );
}

/**
 * Resolve the availability domain eligible for Always Free resources.
 *
 * Free-tier capacity lives in the tenancy's home region. When several ADs are
 * available the list is rotated across attempts, since the AD that is full now
 * may free up on the next run.
 *
 * @returns {Promise<string[]>} Availability domain names.
 */
export async function resolveAvailabilityDomains(clients, tenancyId) {
  const res = await clients.identity(
    "GET",
    `/20160918/availabilityDomains?compartmentId=${encodeURIComponent(tenancyId)}`,
  );

  if (res.status !== 200 || !Array.isArray(res.json) || res.json.length === 0) {
    throw new Error("Could not list availability domains. Check OCI_REGION and credentials.");
  }

  return res.json.map((ad) => ad.name);
}

/** Existence check, so repeated cron runs are idempotent. */
export async function findExistingInstance(clients, compartmentId, displayName) {
  const res = await clients.compute(
    "GET",
    `/20160918/instances?compartmentId=${encodeURIComponent(compartmentId)}`,
  );

  if (res.status !== 200 || !Array.isArray(res.json)) {
    return null;
  }

  const live = res.json.filter(
    (instance) =>
      instance.lifecycleState !== "TERMINATED" &&
      instance.lifecycleState !== "TERMINATING",
  );

  if (!displayName) return live[0] ?? null;
  return live.find((instance) => instance.displayName === displayName) ?? null;
}

/** Fetch the public IP attached to an instance, if one is assigned yet. */
export async function findPublicIp(clients, compartmentId, instanceId) {
  const attachments = await clients.compute(
    "GET",
    `/20160918/vnicAttachments?compartmentId=${encodeURIComponent(compartmentId)}` +
      `&instanceId=${encodeURIComponent(instanceId)}`,
  );

  if (attachments.status !== 200 || !Array.isArray(attachments.json)) {
    return null;
  }

  for (const attachment of attachments.json) {
    if (attachment.lifecycleState !== "ATTACHED") continue;

    const vnic = await clients.network("GET", `/20160918/vnics/${attachment.vnicId}`);
    if (vnic.status === 200 && vnic.json?.publicIp) {
      return vnic.json.publicIp;
    }
  }

  return null;
}

export { ociFetch };
