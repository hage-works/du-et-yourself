import assert from "node:assert/strict";
import { test } from "node:test";
import { isPrivate, publicAddresses } from "../src/net.ts";

test("家の中とクラスタの中を指すアドレスだけを断る", () => {
  for (const address of ["10.96.0.1", "127.0.0.1", "169.254.169.254", "172.18.0.2", "192.168.1.1", "0.0.0.0", "::1", "fd00::1", "fe80::1", "::ffff:10.1.2.3", "::ffff:c0a8:101"]) {
    assert.equal(isPrivate(address), true, address);
  }
  for (const address of ["104.16.1.34", "140.82.112.3", "172.15.0.1", "2606:4700::6810:122", "::ffff:104.16.1.34"]) assert.equal(isPrivate(address), false, address);
});

test("公開のアドレスだけを残し、1 つもなければ断る", async () => {
  const open = { address: "93.184.215.14", family: 4 };
  assert.deepEqual(await publicAddresses("x.example", async () => [{ address: "192.168.1.1", family: 4 }, open]), [open]);
  await assert.rejects(publicAddresses("x.example", async () => [{ address: "192.168.1.1", family: 4 }]), /家の中/);
});
