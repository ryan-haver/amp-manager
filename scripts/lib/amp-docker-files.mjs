import { createHash, randomUUID } from 'node:crypto';
import { base64, checkStorage, find } from './amp-lab-storage.mjs';
import { checkUpload } from './amp-lab-transfers.mjs';
import { eventually, requireProof as check } from './amp-docker-proof.mjs';

// ADS exposes virtual roots in its top-level inventory. A generated physical
// subdirectory gives us an independent listing under the local scratch root.
export function fileChecks(counts) {
  return async ({ call, inventory, unconfirmed }) => {
    const item = { id: randomUUID() };
    const dir = 'amp-manager-' + item.id;
    const file = (method, args) => call('FileManagerPlugin/' + method, args);
    const list = Dir => file('GetDirectoryListing', { Dir });
    const read = async (name, expected) => {
      const chunk = await file('ReadFileChunk', { Filename: dir + '/' + name, Offset: 0, ChunkSize: 256 });
      check(chunk.Result === base64(expected), 'bytes');
    };
    const clear = async () => {
      const trash = await list('.trash');
      check(trash.length === 1 && find(trash, dir, true), 'trash-ownership');
      await file('EmptyTrash', { TrashDirectoryName: '.trash' });
      check(!(await list('.trash')).length, 'trash-restore');
    };
    check(!(await list('.trash')).length && !(await list(dir)).length, 'occupied-scratch');
    await file('CreateDirectory', { NewPath: dir });
    check(!(await list(dir)).length, 'occupied-scratch');
    const text = 'amp-manager baseline ' + item.id;
    const Filename = dir + '/fixture.txt';
    await file('WriteFileChunk', { Filename, Offset: 0, Data: base64(text), FinalChunk: true });
    check(find(await list(dir), 'fixture.txt', false).SizeBytes === Buffer.byteLength(text));
    await read('fixture.txt', text);
    const first = await file('GetFileChunk', { Filename, Position: 0, Length: Buffer.byteLength(text) });
    check(first.Base64Data === base64(text) && first.BytesLength === Buffer.byteLength(text));
    const hash = await file('CalculateFileMD5Sum', { FilePath: Filename });
    check(hash.Result.toLowerCase() === createHash('md5').update(text).digest('hex'), 'checksum');

    // Reuse the same server-side archive round trip, ZIP parser, upload lock
    // and byte-for-byte assertions used on the two Minecraft managers.
    const options = { item, local: call, stopped: inventory, note() {} };
    for (const exercise of ['archive', 'chunks']) await checkStorage({ ...options, exercise, result: {} });
    await clear();
    for (const exercise of ['resumepart', 'folderbase64', 'exclusion', 'zipfolder']) {
      await checkUpload({ ...options, exercise, result: {} });
    }
    await file('RenameFile', { Filename, NewFilename: 'saved.txt' });
    check(!find(await list(dir), 'fixture.txt', false, false));
    await read('saved.txt', text);

    const before = await counts();
    check(!find(await list(dir), 'marker.txt', false, false));
    await file('DownloadFileFromURL', { Source: 'http://127.0.0.1:18080/marker.txt', TargetDirectory: dir });
    await eventually(async () => find(await list(dir), 'marker.txt', false, false)
      && (await counts()).file === before.file + 1);
    const expected = 'AMP Docker test file\n';
    await read('marker.txt', expected);
    const saved = dir + '/marker.txt';
    const suffix = 'Added by AMP\n';
    await file('AppendFileChunk', { Filename: saved, Data: base64(suffix), Delete: false });
    const result = await file('ReadFileChunk', { Filename: saved, Offset: 0, ChunkSize: 256 });
    if (result.Result === base64(expected)) {
      await read('marker.txt', expected);
      unconfirmed('FileManagerPlugin/AppendFileChunk', 'append-unchanged');
    } else await read('marker.txt', expected + suffix);
    // The URL transfer may still have a completed task in AMP's task
    // list for several seconds after the final bytes are readable.
    await eventually(async () => !(await call('Core/GetTasks')).length);
    await inventory();
    await file('TrashDirectory', { DirectoryName: dir });
    await readFromTrash();
    await clear();

    async function readFromTrash() {
      check(!(await list(dir)).length);
      const copy = await file('ReadFileChunk', { Filename: '.trash/' + dir + '/saved.txt', Offset: 0, ChunkSize: 256 });
      check(copy.Result === base64(text));
    }
  };
}
