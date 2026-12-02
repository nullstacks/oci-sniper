import { test } from "node:test";
import assert from "node:assert/strict";

import { resolveImage } from "../src/oci-resources.js";

const images = (list) => ({
  compute: async () => ({ status: 200, json: list }),
});

test("resolveImage falls back to any AVAILABLE image, not the newest one", async () => {
  const clients = images([
    { id: "ocid1.image.new", displayName: "Canonical Ubuntu 22.04", lifecycleState: "SUPERSEDED" },
    { id: "ocid1.image.old", displayName: "Canonical Ubuntu 22.04 Minimal", lifecycleState: "AVAILABLE" },
  ]);

  // Before this fix the SUPERSEDED newest image was chosen and the launch failed.
  const id = await resolveImage(
    clients,
    "ocid1.compartment.oc1..x",
    "VM.Standard.A1.Flex",
    "Canonical Ubuntu",
    "22.04",
  );
  assert.equal(id, "ocid1.image.old");
});

test("resolveImage throws when no AVAILABLE image exists", async () => {
  const clients = images([
    { id: "ocid1.image.new", displayName: "Canonical Ubuntu 22.04", lifecycleState: "SUPERSEDED" },
  ]);

  await assert.rejects(
    resolveImage(
      clients,
      "ocid1.compartment.oc1..x",
      "VM.Standard.A1.Flex",
      "Canonical Ubuntu",
      "22.04",
    ),
    /No AVAILABLE image/,
  );
});
