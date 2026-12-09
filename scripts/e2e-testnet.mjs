#!/usr/bin/env node
/**
 * e2e:testnet — Radius testnet post-quantum (ML-DSA-87) lifecycle check.
 *
 * Runs the full client-side PQ flow with NO live infra required (Gate B/C
 * offline portion), and — if a deployed factory + testnet RPC are provided via
 * env — additionally queries the account address on-chain.
 *
 * Offline (always):
 *   1. ML-DSA-87 keygen (FIPS-204 sizes: pub 2592 / sec 4896 / sig 4627)
 *   2. public-key commitment (keccak256) the MLDSAAccount binds
 *   3. sign a stand-in userOpHash
 *   4. encode the UserOp signature (publicKey || signature ≈ 7219 B)
 *   5. encode the exact precompile input (publicKey || signature || message)
 *   6. local verify = what the Radius precompile returns on-chain
 *   7. build the ERC-4337 initCode (factory || createAccount calldata)
 *
 * Live (when RADIUS_TESTNET_RPC and MLDSA_FACTORY are set):
 *   8. factory.getAddress(publicKey, 0) → the account's single PQ address
 *
 * The live handleOps submission + funded send against the deployed EntryPoint
 * (Gate B's on-chain UserOp) is driven by the lighthouse self-handleOps path
 * once the factory is deployed and the funder is seeded; this script proves the
 * crypto and encodings that path depends on.
 *
 * Usage:
 *   node scripts/e2e-testnet.mjs            # offline lifecycle
 *   RADIUS_TESTNET_RPC=... MLDSA_FACTORY=0x... node scripts/e2e-testnet.mjs
 */
import {
  generateMlDsa87Keypair,
  mlDsa87Sign,
  mlDsa87Verify,
  mlDsaPublicKeyHash,
  encodeUserOpSignature,
  decodeUserOpSignature,
  encodeMlDsaPrecompileInput,
  buildMldsaInitCode,
  getMldsaAccountAddress,
  MLDSA87,
  RADIUS_TESTNET,
} from "../packages/core/src/index.ts";

const json = process.argv.includes("--json");
const results = [];
function step(name, fn) {
  const t0 = performance.now();
  try {
    const detail = fn();
    const ms = +(performance.now() - t0).toFixed(1);
    results.push({ step: name, ok: true, ms, ...detail });
    if (!json) console.log(`  ✓ ${name}${detail?.note ? ` — ${detail.note}` : ""} (${ms}ms)`);
    return detail;
  } catch (e) {
    results.push({ step: name, ok: false, error: e.message });
    if (!json) console.log(`  ✗ ${name} — ${e.message}`);
    throw e;
  }
}

async function main() {
  if (!json) {
    console.log(`\n🔐 Radius testnet post-quantum e2e (ML-DSA-87)`);
    console.log(`   chain ${RADIUS_TESTNET.chainId} · precompile ${RADIUS_TESTNET.mldsaPrecompile}\n`);
  }

  const kp = step("keygen", () => {
    const k = generateMlDsa87Keypair();
    if (k.publicKey.length !== MLDSA87.publicKeyBytes) throw new Error("bad pubkey size");
    if (k.secretKey.length !== MLDSA87.secretKeyBytes) throw new Error("bad seckey size");
    return { note: `pub ${k.publicKey.length} / sec ${k.secretKey.length}`, _k: k };
  })._k;

  step("commitment", () => ({ note: mlDsaPublicKeyHash(kp.publicKey).slice(0, 18) + "…" }));

  const userOpHash = new Uint8Array(32);
  crypto.getRandomValues(userOpHash);

  const sig = step("sign userOpHash", () => {
    const s = mlDsa87Sign(kp.secretKey, userOpHash);
    if (s.length !== MLDSA87.signatureBytes) throw new Error("bad sig size");
    return { note: `sig ${s.length} B`, _s: s };
  })._s;

  step("encode userOp signature", () => {
    const packed = encodeUserOpSignature(kp.publicKey, sig);
    const back = decodeUserOpSignature(packed);
    if (!mlDsa87Verify(back.publicKey, userOpHash, back.signature)) throw new Error("decode roundtrip failed");
    return { note: `${(packed.length - 2) / 2} B on-wire` };
  });

  step("encode precompile input", () => {
    const input = encodeMlDsaPrecompileInput(kp.publicKey, sig, userOpHash);
    return { note: `${(input.length - 2) / 2} B` };
  });

  step("local verify (precompile stand-in)", () => {
    if (!mlDsa87Verify(kp.publicKey, userOpHash, sig)) throw new Error("verify=false");
    const bad = new Uint8Array(userOpHash);
    bad[0] ^= 1;
    if (mlDsa87Verify(kp.publicKey, bad, sig)) throw new Error("tampered message accepted");
    return { note: "valid accepted, tampered rejected" };
  });

  const factory = process.env.MLDSA_FACTORY ?? "0x00000000000000000000000000000000000000Fa";
  step("build initCode", () => {
    const initCode = buildMldsaInitCode(factory, kp.publicKey, 0n);
    return { note: `${(initCode.length - 2) / 2} B` };
  });

  // ── Live precompile proof (optional) ──
  // Calls the real Radius ML-DSA-87 precompile via eth_call with our encoded
  // input. Success = output ends 0x…01 for a valid sig, 0x…00 for a tampered
  // one, and it never reverts. This is Gate B's precompile accept/reject proof.
  const rpc = process.env.RADIUS_TESTNET_RPC ?? RADIUS_TESTNET.rpc;
  const precompile = RADIUS_TESTNET.mldsaPrecompile;
  if (process.env.LIVE_PRECOMPILE === "1" || process.env.RADIUS_TESTNET_RPC) {
    async function ethCall(data) {
      const res = await fetch(rpc, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "eth_call", params: [{ to: precompile, data }, "latest"] }),
      });
      const j = await res.json();
      if (j.error) throw new Error(j.error.message || JSON.stringify(j.error));
      return j.result;
    }
    const t0 = performance.now();
    try {
      const validOut = await ethCall(encodeMlDsaPrecompileInput(kp.publicKey, sig, userOpHash));
      const bad = new Uint8Array(userOpHash); bad[0] ^= 1;
      const invalidOut = await ethCall(encodeMlDsaPrecompileInput(kp.publicKey, sig, bad));
      const ms = +(performance.now() - t0).toFixed(1);
      const validOk = typeof validOut === "string" && validOut.endsWith("01");
      const invalidOk = typeof invalidOut === "string" && invalidOut.endsWith("00");
      const ok2 = validOk && invalidOk;
      results.push({ step: "live precompile", ok: ok2, ms, validOut, invalidOut });
      if (!json) console.log(`  ${ok2 ? "✓" : "✗"} live precompile — valid→${validOut?.slice(-4)} tampered→${invalidOut?.slice(-4)} (${ms}ms)`);
    } catch (e) {
      results.push({ step: "live precompile", ok: false, error: e.message });
      if (!json) console.log(`  ✗ live precompile — ${e.message}`);
    }
  } else if (!json) {
    console.log(`\n  ⓘ Live precompile skipped (set LIVE_PRECOMPILE=1 or RADIUS_TESTNET_RPC to enable).`);
  }

  // ── Live account address (optional) ──
  if (rpc && process.env.MLDSA_FACTORY) {
    await (async () => {
      const t0 = performance.now();
      try {
        const addr = await getMldsaAccountAddress({ rpc, factory, publicKey: kp.publicKey, salt: 0n });
        const ms = +(performance.now() - t0).toFixed(1);
        results.push({ step: "live getAddress", ok: true, ms, address: addr });
        if (!json) console.log(`  ✓ live getAddress → ${addr} (${ms}ms)`);
      } catch (e) {
        results.push({ step: "live getAddress", ok: false, error: e.message });
        if (!json) console.log(`  ✗ live getAddress — ${e.message}`);
      }
    })();
  } else if (!json) {
    console.log(`\n  ⓘ Live getAddress skipped (set RADIUS_TESTNET_RPC + MLDSA_FACTORY to enable).`);
  }

  const ok = results.every((r) => r.ok);
  if (json) {
    console.log(JSON.stringify({ ok, network: "testnet", protocol: "radius-mldsa87", results }, null, 2));
  } else {
    console.log(`\n${ok ? "✅" : "❌"} PQ e2e ${ok ? "passed" : "failed"} — ${results.filter((r) => r.ok).length}/${results.length} steps\n`);
  }
  process.exit(ok ? 0 : 1);
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});
