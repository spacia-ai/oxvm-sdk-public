/** The highest Node-API operation set this value owner serves (ADR 0026, 2.8). Set 0 is the
 * earlier hosts' 145 functions; set 1 adds the six of nativeSetOneOperation (2.11 to
 * 2.13); set 2 syncs buffers in both directions at every handover (buffer-push frames) and
 * serves the typed-array, DataView and ArrayBuffer operations of arraybuffers.ts; set 3 adds
 * node_api_create_buffer_from_arraybuffer (154/154 stable Node-API 1-10); set 4 adds batched
 * property/class marshaling (nativeSetFourOperation, SL-15). A host names its set in its ELF. */
export const NATIVE_OPERATION_SET = 4;

/** Whether `operation` is one of the functions operation set 1 adds. Their answers are pinned
 * Node's; with no Bun oracle recorded, a Bun process that calls one fails explicitly. */
export function nativeSetOneOperation(operation: string): boolean {
  switch (operation) {
    case "napi_get_all_property_names": case "napi_run_script": case "node_api_set_prototype":
    case "node_api_create_object_with_properties": case "node_api_is_sharedarraybuffer": case "node_api_post_finalizer":
      return true;
    default: return false;
  }
}

/** Whether `operation` is one of the batched marshaling operations added in operation set 4 (`SL-15`). */
export function nativeSetFourOperation(operation: string): boolean {
  switch (operation) {
    case "oxvm_define_properties_batch":
    case "oxvm_define_class_batch":
    case "oxvm_get_named_properties_batch":
    case "oxvm_set_named_properties_batch":
      return true;
    default: return false;
  }
}
