// Later non-attached init mutation to callee's prototype: `new ProtoClass()` must run BEFORE init
// patches `ProtoClass.prototype.tag`.
export class ProtoClass {
  constructor() {
    this.tagAtCtor = this.tag
  }
}
export const protoInst = /*#__PURE__*/ new ProtoClass()
if (globalThis.__sound_log) {
  ProtoClass.prototype.tag = 'patched'
}
export function protoOnlyA() {
  return 'PROTO_A'
}
