import { createHash } from 'node:crypto';
import { setTimeout as delay } from 'node:timers/promises';
import { invalid } from './amp-evidence.mjs';
import { find, nonce, quiet } from './amp-lab-storage.mjs';
import { releaseManifest as release } from './amp-release-data.mjs';

// Only inert public metadata in a fresh directory under the original fixture.
// Unknown content is preserved for review. Never follow a download link from
// the provider or empty the manager's trash.
export async function checkManifest({ item, source, local, stopped, result, note }) {
  if (source.version !== release.version) invalid('unsupported-manifest-version');
  const base = 'amp-manager-' + item.id, name = 'release-' + nonce();
  const folder = base + '/' + name, file = release.version + '.json';
  const proof = result.manifest = {};
  const list = Dir => local('FileManagerPlugin/GetDirectoryListing', { Dir });
  const idle = async () => {
    await quiet(stopped, local);
    if (Object.keys(await local('Core/GetUserList')).length) invalid('unexpected-game-users');
  };
  async function empty() {
    find(await list(base), name, true);
    if ((await list(folder)).length) invalid('lab-directory-not-empty');
  }
  async function verifyContent() {
    find(await list(base), name, true);
    const files = await list(folder);
    if (files.length !== 1) invalid('unexpected-manifest-directory');
    const record = find(files, file, false);
    if ((record.SizeBytes ?? record.sizeBytes ?? record.Size) !== release.bytes) invalid('unexpected-manifest-size');
    const chunk = await local('FileManagerPlugin/ReadFileChunk', { Filename: folder + '/' + file, Offset: 0, ChunkSize: release.bytes });
    const bytes = Buffer.from(chunk.Result, 'base64');
    const digest = createHash('sha256').update(bytes).digest('hex');
    if (bytes.length !== release.bytes || digest !== release.sha256 || bytes.toString('base64') !== chunk.Result) {
      invalid('release-manifest-mismatch');
    }
    proof.bytes = bytes.length;
    proof.digest = digest;
  }
  await idle();
  if (find(await list(base), name, true, false)) invalid('lab-file-already-exists');
  note('release-folder-requested', item);
  await local('FileManagerPlugin/CreateDirectory', { NewPath: folder }, empty);
  await idle();
  await empty();
  note('release-download-requested', item);
  await local('FileManagerPlugin/DownloadFileFromURL', { Source: release.source, TargetDirectory: folder }, async () => {
    for (let poll = 1; poll <= 31; poll++) {
      await stopped();
      proof.polls = poll;
      if (!(await local('Core/GetTasks')).length) {
        await verifyContent();
        proof.verified = true;
        return;
      }
      if (poll < 31) await delay(1000);
    }
    invalid('release-download-unconfirmed');
  });
  note('release-download-verified', item);
  await idle();
  await verifyContent();
  proof.rechecked = true;
  note('release-trash-requested', item);
  await local('FileManagerPlugin/TrashDirectory', { DirectoryName: folder }, async () => {
    if (find(await list(base), name, true, false)) invalid('release-folder-remains');
    proof.trashed = true;
  });
  note('release-folder-trashed', item);
}
