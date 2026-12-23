import { Address, xdr } from "@stellar/stellar-sdk";
import { scValToJs } from "./scval.js";

// Used by: planned explorer transaction authorization-chain display.
// Roadmap reference: CHANGELOG.md Issue #4 documents this decoder as the basis
// for surfacing InvokeHostFunctionOp auth[] signer and invocation details.

/**
 * Extract and decode the ContractAuth (SorobanAuthorizationEntry) entries of
 * every InvokeHostFunctionOp in the input.
 *
 * @param {string|object} input - base64 XDR TransactionEnvelope (v0, v1 or
 *   fee-bump) or Operation, or a parsed Operation or InvokeHostFunctionOp
 * @returns {Array<{operationIndex: number, signer: string|null, nonce: BigInt|null, rootInvocation: object}>}
 *   empty when no operation invokes a host function
 * @throws if a string is neither a TransactionEnvelope nor an Operation
 */
export function extractContractAuth(input) {
  return invokeOps(input).flatMap(({ op, operationIndex }) =>
    (op.auth ?? []).map((entry) => ({
      operationIndex,
      ...decodeAuthEntry(entry),
    })),
  );
}

/** List the InvokeHostFunctionOps in `input` with their operation positions. */
function invokeOps(input) {
  let operations;

  if (typeof input === "string") {
    let envelope;
    try {
      envelope = xdr.TransactionEnvelope.fromXDR(input, "base64");
    } catch {
      operations = [xdr.Operation.fromXDR(input, "base64")];
    }
    if (envelope) operations = envelopeTransaction(envelope).operations;
  } else if (input.body) {
    operations = [input];
  } else {
    // Already a parsed InvokeHostFunctionOp
    return [{ op: input, operationIndex: 0 }];
  }

  return operations.flatMap((operation, operationIndex) =>
    operation.body.type === "invokeHostFunction"
      ? [{ op: operation.body.invokeHostFunctionOp, operationIndex }]
      : [],
  );
}

/** The transaction that carries the operations, unwrapping a fee bump. */
function envelopeTransaction(envelope) {
  switch (envelope.type) {
    case "envelopeTypeTxFeeBump":
      return envelope.feeBump.tx.innerTx.v1.tx;
    case "envelopeTypeTxV0":
      return envelope.v0.tx;
    default:
      return envelope.v1.tx;
  }
}

/** The address credentials of an entry, or null for source-account ones. */
function addressCredentials(credentials) {
  switch (credentials.type) {
    case "sorobanCredentialsAddress":
      return credentials.address;
    case "sorobanCredentialsAddressV2":
      return credentials.addressV2;
    case "sorobanCredentialsAddressWithDelegates":
      return credentials.addressWithDelegates.addressCredentials;
    default:
      return null;
  }
}

/**
 * Decode a single SorobanAuthorizationEntry into a plain object.
 *
 * @param {xdr.SorobanAuthorizationEntry} entry
 * @returns {{ signer: string|null, nonce: BigInt|null, rootInvocation: object }}
 */
function decodeAuthEntry(entry) {
  // sorobanCredentialsSourceAccount has no signer/nonce fields
  const creds = addressCredentials(entry.credentials);

  return {
    signer: creds ? Address.fromScAddress(creds.address).toString() : null,
    nonce: creds ? BigInt(creds.nonce) : null,
    rootInvocation: decodeInvocation(entry.rootInvocation),
  };
}

/**
 * Recursively decode a SorobanAuthorizedInvocation.
 *
 * @param {xdr.SorobanAuthorizedInvocation} invocation
 * @returns {{ function: object, subInvocations: object[] }}
 */
function decodeInvocation(invocation) {
  const fn = invocation.function;
  let decodedFn;

  if (fn.type === "sorobanAuthorizedFunctionTypeContractFn") {
    const { contractAddress, functionName, args } = fn.contractFn;
    decodedFn = {
      type: "contractFn",
      contractId: Address.fromScAddress(contractAddress).toString(),
      functionName: functionName.toString(),
      args: (args ?? []).map(scValToJs),
    };
  } else if (fn.type.startsWith("sorobanAuthorizedFunctionTypeCreateContract")) {
    decodedFn = { type: "createContract" };
  } else {
    decodedFn = { type: fn.type };
  }

  return {
    function: decodedFn,
    subInvocations: (invocation.subInvocations ?? []).map(decodeInvocation),
  };
}
