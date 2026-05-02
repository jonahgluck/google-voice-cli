import protobuf from "protobufjs";

/**
 * pblite: JSON-array form of a protobuf message.
 * Array[i] holds the value for field number i+1; missing fields are null.
 * Used by Google's web clients as `application/json+protobuf`.
 */

function encodeValue(value: any, field: protobuf.Field): any {
  if (value == null) return null;

  if (field.resolvedType instanceof protobuf.Type) {
    return encodeMessage(field.resolvedType, value);
  }
  if (field.resolvedType instanceof protobuf.Enum) {
    if (typeof value === "string") {
      const num = field.resolvedType.values[value];
      if (num === undefined) throw new Error(`unknown enum value ${value} for ${field.name}`);
      return num;
    }
    return value;
  }
  if (field.type === "bytes") {
    if (typeof value === "string") return Buffer.from(value).toString("base64");
    if (Buffer.isBuffer(value)) return value.toString("base64");
    if (value instanceof Uint8Array) return Buffer.from(value).toString("base64");
  }
  return value;
}

export function encodeMessage(type: protobuf.Type, message: any): any[] {
  let maxId = 0;
  for (const field of type.fieldsArray) {
    if (field.id > maxId) maxId = field.id;
  }
  const out: any[] = new Array(maxId).fill(null);

  for (const field of type.fieldsArray) {
    const value = message[field.name];
    if (value === undefined || value === null) continue;
    if (field.repeated) {
      if ((value as any[]).length === 0) continue;
      out[field.id - 1] = (value as any[]).map((v) => encodeValue(v, field));
      continue;
    }
    // proto3: skip default-valued scalars so we match the Go reference encoder.
    if (!field.resolvedType) {
      if (typeof value === "string" && value === "") continue;
      if (typeof value === "number" && value === 0) continue;
      if (typeof value === "boolean" && value === false) continue;
    }
    out[field.id - 1] = encodeValue(value, field);
  }

  return out;
}

function decodeValue(value: any, field: protobuf.Field): any {
  if (value == null) return undefined;
  if (field.resolvedType instanceof protobuf.Type) {
    return decodeMessage(field.resolvedType, value);
  }
  if (field.resolvedType instanceof protobuf.Enum) {
    return field.resolvedType.valuesById[value] ?? value;
  }
  if (field.type === "bytes" && typeof value === "string") {
    return Buffer.from(value, "base64");
  }
  return value;
}

export function decodeMessage(type: protobuf.Type, arr: any): any {
  if (!Array.isArray(arr)) return arr;
  const out: any = {};
  for (const field of type.fieldsArray) {
    const idx = field.id - 1;
    if (idx >= arr.length) continue;
    const raw = arr[idx];
    if (raw == null) continue;
    if (field.repeated) {
      out[field.name] = (raw as any[]).map((v) => decodeValue(v, field));
    } else {
      out[field.name] = decodeValue(raw, field);
    }
  }
  return out;
}
