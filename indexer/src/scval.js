import { Address } from "@stellar/stellar-sdk";

/**
 * Convert any ScVal XDR object to a native JavaScript value.
 * Uses BigInt for i64/u64/i128/u128 to prevent precision loss.
 *
 * @param {xdr.ScVal} val
 * @returns {*} native JS primitive, object, or array
 */
export function scValToJs(val) {
  if (!val) {
    return null;
  }

  const type = val.type;

  switch (type) {
    case "scvBool":
      return val.b;

    case "scvVoid":
      return null;

    case "scvError":
      return { error: val.error.type };

    case "scvU32":
      return val.u32;

    case "scvI32":
      return val.i32;

    case "scvU64":
      return BigInt(val.u64);

    case "scvI64":
      return BigInt(val.i64);

    case "scvTimepoint":
      return BigInt(val.timepoint);

    case "scvDuration":
      return BigInt(val.duration);

    case "scvU128": {
      const u = val.u128;
      const hiB = BigInt.asUintN(64, BigInt(u.hi));
      const loB = BigInt.asUintN(64, BigInt(u.lo));
      return BigInt.asUintN(128, (hiB << 64n) | loB);
    }

    case "scvI128": {
      const i = val.i128;
      const hiB = BigInt(i.hi);
      const loB = BigInt.asUintN(64, BigInt(i.lo));
      return BigInt.asIntN(128, (hiB << 64n) | loB);
    }

    case "scvU256": {
      const u = val.u256;
      const hiHiB = BigInt.asUintN(64, BigInt(u.hiHi));
      const hiLoB = BigInt.asUintN(64, BigInt(u.hiLo));
      const loHiB = BigInt.asUintN(64, BigInt(u.loHi));
      const loLoB = BigInt.asUintN(64, BigInt(u.loLo));
      return BigInt.asUintN(256, (hiHiB << 192n) | (hiLoB << 128n) | (loHiB << 64n) | loLoB);
    }

    case "scvI256": {
      const i = val.i256;
      const hiHiB = BigInt(i.hiHi);
      const hiLoB = BigInt.asUintN(64, BigInt(i.hiLo));
      const loHiB = BigInt.asUintN(64, BigInt(i.loHi));
      const loLoB = BigInt.asUintN(64, BigInt(i.loLo));
      return BigInt.asIntN(256, (hiHiB << 192n) | (hiLoB << 128n) | (loHiB << 64n) | loLoB);
    }

    case "scvBytes":
      return Buffer.from(val.bytes.value).toString("hex");

    case "scvString":
      return val.str.toString();

    case "scvSymbol":
      return val.sym.toString();

    case "scvVec":
      return (val.vec ?? []).map(scValToJs);

    case "scvMap": {
      const obj = {};
      for (const entry of val.map ?? []) {
        const k = scValToJs(entry.key);
        obj[String(k)] = scValToJs(entry.val);
      }
      return obj;
    }

    case "scvAddress":
      return Address.fromScAddress(val.address).toString();

    case "scvLedgerKeyContractInstance":
      return "";

    case "scvLedgerKeyNonce":
      return `<nonce:${BigInt(val.nonceKey.nonce)}>`;

    case "scvContractInstance":
      return "";

    default:
      return String(val);
  }
}
