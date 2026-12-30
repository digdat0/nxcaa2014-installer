// renut_nx_ultimate_installer (from rr6-nx-installer, kameo-nx-installer, banjo-nx-installer): serves the zip the page makes as a normal browser download, streamed while it is being made.
// The download part of bejeweled3-nx-installer's sw.js (from nfsmw-nx-installer's, StevensND, GPL-3.0); the prototype
// does not keep an offline copy of the page. The worker sends the zip through a MessagePort, one chunk per "pull", so
// memory use stays bounded however big the zip is (the game alone is 6 GB).
const jobs = new Map();
const activeStreams = new Map();

self.addEventListener('install', () => self.skipWaiting());
self.addEventListener('activate', (event) => event.waitUntil(self.clients.claim()));

self.addEventListener('message', (event) => {
  const data = event.data || {};
  if (data.type === 'download') {
    const [port, ack] = event.ports;
    jobs.set(data.id, { id: data.id, port, size: data.size, filename: data.filename });
    ack.postMessage('registered');
  } else if (data.type === 'cancel') {
    jobs.delete(data.id);
    const abort = activeStreams.get(data.id);
    if (abort) {
      activeStreams.delete(data.id);
      abort();
    }
  } else if (data.type === 'claim') {
    event.waitUntil(self.clients.claim());
  }
  // "ping" messages only keep this worker alive while a download is running.
});

self.addEventListener('fetch', (event) => {
  const match = /\/download\/([\w-]+)\/[^/]+$/.exec(new URL(event.request.url).pathname);
  if (!match) return;
  const job = jobs.get(match[1]);
  if (!job) return;
  jobs.delete(match[1]);
  event.respondWith(serveDownload(job));
});

function serveDownload(job) {
  const { id, port } = job;
  const stream = new ReadableStream(
    {
      start(controller) {
        activeStreams.set(id, () => {
          try { controller.error(new Error('Cancelled by user')); } catch {}
        });
        port.onmessage = ({ data }) => {
          if (data.type === 'chunk') controller.enqueue(new Uint8Array(data.buffer));
          else if (data.type === 'end') { activeStreams.delete(id); controller.close(); }
          else if (data.type === 'error') { activeStreams.delete(id); controller.error(new Error(data.message)); }
        };
      },
      pull() {
        port.postMessage({ type: 'pull' });
      },
      cancel() {
        activeStreams.delete(id);
        port.postMessage({ type: 'cancel' });
      },
    },
    { highWaterMark: 4 },
  );
  // rr6-nx-installer: no Content-Length when the size is known only at the end (the archives packed as they stream)
  const headers = { 'Content-Type': 'application/zip', 'Content-Disposition': `attachment; filename="${job.filename}"` };
  if (Number.isFinite(job.size)) headers['Content-Length'] = String(job.size);
  return new Response(stream, { headers });
}
