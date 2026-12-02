import { test } from "node:test";
import assert from "node:assert/strict";

import { run } from "../src/index.js";

// Minimal valid environment; run() validates before touching the network,
// so these tests never make a real request.
const validEnv = {
  OCI_USER_OCID: "ocid1.user.oc1..example",
  OCI_TENANCY_OCID: "ocid1.tenancy.oc1..example",
  OCI_FINGERPRINT: "aa:bb:cc:dd:ee:ff:00:11:22:33:44:55:66:77:88:99",
  OCI_PRIVATE_KEY: "-----BEGIN PRIVATE KEY-----\nAAAA\n-----END PRIVATE KEY-----",
  OCI_REGION: "ap-mumbai-1",
  SSH_PUBLIC_KEY: "ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIOMexample",
};

test("run rejects a non-numeric BOOT_VOLUME_GB", async () => {
  await assert.rejects(run({ ...validEnv, BOOT_VOLUME_GB: "abc" }), /BOOT_VOLUME_GB/);
});

test("run rejects a boot volume below the OCI minimum of 50 GB", async () => {
  await assert.rejects(run({ ...validEnv, BOOT_VOLUME_GB: "20" }), /BOOT_VOLUME_GB/);
});

test("run rejects a non-positive size in OCI_SIZES", async () => {
  await assert.rejects(run({ ...validEnv, OCI_SIZES: "0:0" }), /Invalid size/);
});
