import { execFile } from 'node:child_process';
import { createHash, createPublicKey } from 'node:crypto';
import { once } from 'node:events';
import { createServer } from 'node:https';
import { promisify } from 'node:util';

// The certificate and key exist only in fixture memory. The pin is passed to the
// disposable Obsidian process. The system certificate stores are never opened.
export async function withDesktopBackend(backend, check) {
  const certificateCommand = `
    $ErrorActionPreference = 'Stop'
    $rsa = [System.Security.Cryptography.RSA]::Create(2048)
    $request = [System.Security.Cryptography.X509Certificates.CertificateRequest]::new(
      'CN=localhost', $rsa, 'SHA256', [System.Security.Cryptography.RSASignaturePadding]::Pkcs1)
    $sans = [System.Security.Cryptography.X509Certificates.SubjectAlternativeNameBuilder]::new()
    $sans.AddIpAddress([Net.IPAddress]::Loopback)
    $sans.AddDnsName('localhost')
    $request.CertificateExtensions.Add($sans.Build())
    $now = [DateTimeOffset]::UtcNow
    $certificate = $request.CreateSelfSigned($now.AddMinutes(-1), $now.AddMinutes(10))
    @{cert=$certificate.ExportCertificatePem(); key=$rsa.ExportPkcs8PrivateKeyPem()} | ConvertTo-Json -Compress
  `;
  const { stdout } = await promisify(execFile)('pwsh.exe', ['-NoProfile', '-NonInteractive', '-Command', certificateCommand],
    { windowsHide: true });
  const tls = JSON.parse(stdout);
  const spki = createPublicKey(tls.cert).export({ format: 'der', type: 'spki' });
  const pin = createHash('sha256').update(spki).digest('base64');
  const captures = [];
  const server = createServer(tls, async (request, response) => {
    if (!['/api/v1/tasks/list', '/api/v1/tasks/complete', '/api/v1/tasks/reopen', '/api/v1/obsidian/capture'].includes(request.url) ||
        !['POST', 'OPTIONS'].includes(request.method)) {
      response.writeHead(404).end();
      return;
    }
    try {
      const chunks = [];
      for await (const chunk of request) chunks.push(chunk);
      const body = Buffer.concat(chunks).toString();
      const result = await backend.fetch(request.url, { method: request.method, headers: request.headers, body: body || undefined });
      if (request.url.endsWith('/capture') && request.method === 'POST') captures.push(JSON.parse(body));
      response.writeHead(result.status, Object.fromEntries(result.headers)).end(await result.text());
    } catch {
      response.writeHead(500).end();
    }
  });
  server.listen(0, '127.0.0.1');
  try {
    await once(server, 'listening');
    await check({ origin: 'https://localhost:' + server.address().port, pin, captures });
  } finally {
    const closed = once(server, 'close');
    server.close();
    server.closeAllConnections();
    await closed;
  }
}
