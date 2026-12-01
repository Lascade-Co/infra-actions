// Browser stand-in for node:crypto, as the tool uses it: createHash("sha256").update(text).digest("hex")
// (src/core/naming.ts). Synchronous, like Node's, which Web Crypto is not.
import { sha256 } from "@noble/hashes/sha2.js";
import { bytesToHex, utf8ToBytes } from "@noble/hashes/utils.js";

export interface Hash {
  update(s: string): this;
  digest(enc: "hex"): string;
}

export function createHash(alg: "sha256"): Hash {
  if (alg !== "sha256") throw new Error(`createHash(${JSON.stringify(alg)}) is not available in the browser`);
  const h = sha256.create();
  return {
    update(s: string) {
      h.update(utf8ToBytes(s));
      return this;
    },
    digest(enc: "hex") {
      if (enc !== "hex") throw new Error(`digest(${JSON.stringify(enc)}) is not available in the browser`);
      return bytesToHex(h.digest());
    },
  };
}
