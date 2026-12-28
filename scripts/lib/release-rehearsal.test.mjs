import { test } from 'node:test';
import assert from 'node:assert/strict';
import { verifyRemoteAssets } from './release-rehearsal.mjs';
import { sha256 } from './release-files.mjs';

test('远端资产缺 digest 时按原始字节下载核对，不把安装器当 UTF-8 文本', () => {
  // 含非法 UTF-8 序列与 NUL；一旦被当字符串解码再编码，字节与 sha256 都会变。
  const bytes = Buffer.from([0xff, 0xfe, 0x00, 0x01, 0x80, 0x41]);
  const calls = [];
  const plan = { assets: ['C:/out/RayBend_test.exe'] };
  const remote = { draft: false, assets: [{ name: 'RayBend_test.exe', id: 73, size: bytes.length, digest: null }] };
  const missing = verifyRemoteAssets({
    plan,
    remote,
    requireAll: true,
    readFile: () => bytes,
    command: (command, args, options) => {
      calls.push({ command, args, options });
      assert.equal(command, 'gh');
      assert.deepEqual(args, ['api', 'repos/C-Thun/raybend/releases/assets/73', '-H', 'Accept: application/octet-stream']);
      assert.equal(options.encoding, null, '必须保留原始字节');
      assert.equal(options.maxBuffer, bytes.length + 1024 * 1024);
      return bytes;
    },
  });
  assert.deepEqual(missing, []);
  assert.equal(calls.length, 1);
});

test('远端字节不一致时仍拒绝；已有 digest 时不额外下载', () => {
  const local = Buffer.from('local bytes');
  const remoteBytes = Buffer.from('remote byte');
  assert.equal(local.length, remoteBytes.length);
  assert.throws(() => verifyRemoteAssets({
    plan: { assets: ['/out/a.exe'] },
    remote: { draft: false, assets: [{ name: 'a.exe', id: 1, size: local.length, digest: `sha256:${sha256(remoteBytes)}` }] },
    readFile: () => local,
    command: () => { throw new Error('有 digest 时不该下载'); },
  }), /已有远程资产与本地不符/);
});
