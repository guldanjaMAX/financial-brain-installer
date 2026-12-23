import test from 'node:test';
import assert from 'node:assert/strict';
import * as reader from '../src/lib/upload-extract.js';
const eml = text => reader.extractOwnerUpload({}, {mediaType:'message/rfc822', bytes:new TextEncoder().encode(text)});
const body = ['MIME-Version: 1.0','Content-Type: multipart/mixed; boundary="sample"','','--sample','Content-Type: text/plain','','body-marker','--sample','Content-Type: application/octet-stream','Content-Disposition: attachment; filename="fixture.bin"','','attachment-marker','--sample--',''].join('\r\n');
test('multipart mail retains text and attachment name only',async()=>{
  const parsed=await eml(body);
  assert.match(parsed.content,/body-marker/); assert.match(parsed.content,/fixture\.bin/); assert.doesNotMatch(parsed.content,/attachment-marker/);
});
test('oversized subject reaches the mail reader limit',async()=>{
  assert.match((await eml('Subject: fixture\r\n'+body)).content,/body-marker/);
  await assert.rejects(eml('Subject: '+'a'.repeat(270000)+'\r\n'+body),{code:'unreadable_upload'});
});
test('binary type count and byte limits',()=>{
  assert.equal(Object.keys(reader.OWNER_BINARY_MEDIA).length,8);
  assert.deepEqual([reader.OWNER_BINARY_UPLOAD_MAX_BYTES,reader.OWNER_IMAGE_UPLOAD_MAX_BYTES,reader.OWNER_EXTRACTED_TEXT_MAX_BYTES],[8388608,3000000,1000000]);
});
test('signature mismatch reports the media check',async()=>{
  await assert.rejects(reader.extractOwnerUpload({}, {mediaType:'image/jpeg',bytes:Uint8Array.of(137,80,78,71,13,10,26,10)}),{code:'upload_media_mismatch'});
});
test('decoder rejects malformed base64',()=>{
  assert.equal(reader.decodeUploadBase64('YQ==')[0],97);
  assert.throws(()=>reader.decodeUploadBase64('!!!!'),{code:'invalid_upload_base64'});
});
