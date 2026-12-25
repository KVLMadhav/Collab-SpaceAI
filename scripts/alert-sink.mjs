// A receiver for Alertmanager webhooks on this machine: prints one JSON line per delivery.
// It proves that alerts are delivered, not that a person sees them.
// Usage: node scripts/alert-sink.mjs [port]   then ALERT_WEBHOOK_URL=http://host.docker.internal:<port>/
import { createServer } from 'node:http';

const port = Number(process.argv[2] ?? 9099);

createServer((req, res) => {
  let body = '';
  req.on('data', (chunk) => (body += chunk));
  req.on('end', () => {
    try {
      const { status, alerts } = JSON.parse(body);
      const seen = alerts.map((a) => ({
        rule: a.labels.alertname,
        severity: a.labels.severity,
        status: a.status,
        startsAt: a.startsAt,
        summary: a.annotations.summary,
      }));
      console.log(JSON.stringify({ receivedAt: new Date().toISOString(), status, alerts: seen }));
      res.writeHead(200).end();
    } catch {
      res.writeHead(400).end();
    }
  });
}).listen(port, () => console.error(`waiting for alerts on port ${port}`));
