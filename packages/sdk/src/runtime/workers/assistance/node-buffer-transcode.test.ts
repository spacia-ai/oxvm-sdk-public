import { Buffer } from "buffer";
import { describe, expect, it } from "vitest";
import { createNodeBuffer } from "./node-buffer.ts";

describe("buffer.transcode (Node 24 parity)", () => {
  const nodeBuffer = createNodeBuffer(globalThis, Buffer);

  it("transcodes across utf8, latin1/binary, ascii, and utf16le/ucs2 matching Node 24", () => {
    expect([...nodeBuffer.transcode(Buffer.from("café€😀", "utf8"), "utf8", "latin1")]).toEqual([99, 97, 102, 233, 63, 63]);
    expect([...nodeBuffer.transcode(Buffer.from([0x63, 0x61, 0x66, 0xe9]), "latin1", "utf8")]).toEqual([99, 97, 102, 195, 169]);
    expect([...nodeBuffer.transcode(Buffer.from("A€😀", "utf8"), "utf8", "ascii")]).toEqual([65, 63, 63]);
    expect([...nodeBuffer.transcode(Buffer.from([0x41, 0x80, 0xff]), "ascii", "utf8")]).toEqual([65, 239, 191, 189, 239, 191, 189]);
    expect([...nodeBuffer.transcode(Buffer.from([0x41, 0x80, 0xff]), "ascii", "latin1")]).toEqual([65, 63, 63]);
    expect([...nodeBuffer.transcode(Buffer.from([0x41, 0x00, 0x42]), "utf16le", "utf8")]).toEqual([65]);
    expect([...nodeBuffer.transcode(Buffer.from("😀", "utf16le"), "utf16le", "utf8")]).toEqual([240, 159, 152, 128]);
    expect([...nodeBuffer.transcode(Buffer.from("😀", "utf8"), "utf8", "utf16le")]).toEqual([61, 216, 0, 222]);
    expect([...nodeBuffer.transcode(Buffer.from([0xff, 0xfe, 0x41]), "utf8", "utf8")]).toEqual([239, 191, 189, 239, 191, 189, 65]);
    expect([...nodeBuffer.transcode(Buffer.alloc(0), "utf8", "ascii")]).toEqual([]);
    expect([...nodeBuffer.transcode(Buffer.from("hi"), "UTF-8", "UCS-2")]).toEqual([104, 0, 105, 0]);
    expect([...nodeBuffer.transcode(Buffer.from([0xe9]), "binary", "utf-8")]).toEqual([195, 169]);
  });

  it("rejects invalid source, unknown encodings, and unpaired UTF-16 surrogates like Node 24", () => {
    expect(() => nodeBuffer.transcode("hi", "utf8", "ascii")).toThrow(expect.objectContaining({ name: "TypeError", code: "ERR_INVALID_ARG_TYPE" }));
    expect(() => nodeBuffer.transcode(Buffer.from("hi"), "hex", "utf8")).toThrow(expect.objectContaining({ code: "U_ILLEGAL_ARGUMENT_ERROR" }));
    expect(() => nodeBuffer.transcode(Buffer.from("hi"), "utf8", "base64")).toThrow(expect.objectContaining({ code: "U_ILLEGAL_ARGUMENT_ERROR" }));
    expect(() => nodeBuffer.transcode(Buffer.from("hi"), 123, "utf8")).toThrow(expect.objectContaining({ code: "U_ILLEGAL_ARGUMENT_ERROR" }));
    expect(() => nodeBuffer.transcode(Buffer.from([0x00, 0xd8, 0x41, 0x00]), "utf16le", "utf8")).toThrow(expect.objectContaining({ code: "U_INVALID_CHAR_FOUND" }));
  });
});
