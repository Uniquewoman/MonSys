// Email — a direct port of src/email.js for the Workers runtime. Resend is a
// plain HTTP API, so nothing here needed to change beyond taking `config` as
// a parameter instead of importing a process-wide singleton.

const API_URL = 'https://api.resend.com/emails';

export function isConfigured(config) {
  return !!config.resendApiKey;
}

function esc(text) {
  return String(text == null ? '' : text).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
}

const SEVERITY_META = {
  down: { color: '#7F1D1D', label: 'DOWN' },
  crit: { color: '#DC2626', label: 'CRITICAL' },
  warn: { color: '#D97706', label: 'WARNING' },
  recovered: { color: '#16A34A', label: 'RECOVERED' }
};

function renderAlertHtml(config, { severity, node, siteName, target, detail, at }) {
  const meta = SEVERITY_META[severity] || { color: '#111827', label: severity.toUpperCase() };
  const dashboardUrl = config.publicUrl ? config.publicUrl : null;
  return `
<div style="font-family:-apple-system,Segoe UI,Roboto,Helvetica,Arial,sans-serif;max-width:480px;margin:0 auto;color:#111827">
  <div style="background:${meta.color};color:#fff;padding:14px 18px;border-radius:10px 10px 0 0;font-weight:700;letter-spacing:.02em">
    ${meta.label} &middot; ${esc(node.name)}
  </div>
  <div style="border:1px solid #E5E7EB;border-top:none;border-radius:0 0 10px 10px;padding:18px">
    <table style="width:100%;border-collapse:collapse;font-size:13px">
      <tr><td style="color:#6B7280;padding:4px 0;width:110px">Site</td><td style="padding:4px 0">${esc(siteName || 'Unknown')}</td></tr>
      <tr><td style="color:#6B7280;padding:4px 0">Kind</td><td style="padding:4px 0">${esc(node.kind)}</td></tr>
      ${target ? `<tr><td style="color:#6B7280;padding:4px 0">Target</td><td style="padding:4px 0;font-family:ui-monospace,Menlo,Consolas,monospace">${esc(target)}</td></tr>` : ''}
      <tr><td style="color:#6B7280;padding:4px 0">Detail</td><td style="padding:4px 0;font-family:ui-monospace,Menlo,Consolas,monospace">${esc(detail || '-')}</td></tr>
      <tr><td style="color:#6B7280;padding:4px 0">Time (UTC)</td><td style="padding:4px 0">${esc(new Date(at || Date.now()).toISOString().replace('T', ' ').slice(0, 19))}</td></tr>
    </table>
    ${dashboardUrl ? `<a href="${esc(dashboardUrl)}" style="display:inline-block;margin-top:16px;background:#111827;color:#fff;text-decoration:none;padding:9px 16px;border-radius:8px;font-size:13px;font-weight:600">Open MonSys</a>` : ''}
  </div>
  <p style="color:#9CA3AF;font-size:11px;margin-top:14px">Sent by MonSys because this severity is enabled in Settings &gt; Notifications.</p>
</div>`.trim();
}

export async function send(config, to, subject, html) {
  if (!isConfigured(config) || !to) return false;
  try {
    const res = await fetch(API_URL, {
      method: 'POST',
      headers: { Authorization: 'Bearer ' + config.resendApiKey, 'Content-Type': 'application/json' },
      body: JSON.stringify({ from: config.resendFromAddress, to: [to], subject, html })
    });
    if (!res.ok) {
      const body = await res.text().catch(() => '');
      console.warn('MonSys: email send failed (' + res.status + ') -', body.slice(0, 300));
      return false;
    }
    return true;
  } catch (err) {
    console.warn('MonSys: email send failed -', err.message);
    return false;
  }
}

export async function sendAlert(config, to, severity, node, siteName, target, detail, at) {
  const meta = SEVERITY_META[severity] || { label: severity.toUpperCase() };
  const subject = 'MonSys: ' + node.name + ' ' + (severity === 'recovered' ? 'recovered' : 'is ' + meta.label.toLowerCase());
  return send(config, to, subject, renderAlertHtml(config, { severity, node, siteName, target, detail, at }));
}

function renderAccountEmail({ heading, bodyHtml }) {
  return `
<div style="font-family:-apple-system,Segoe UI,Roboto,Helvetica,Arial,sans-serif;max-width:480px;margin:0 auto;color:#111827">
  <div style="font-weight:700;font-size:16px;margin-bottom:16px">MonSys</div>
  <h2 style="font-size:18px;margin:0 0 12px">${esc(heading)}</h2>
  ${bodyHtml}
  <p style="color:#9CA3AF;font-size:11px;margin-top:24px">If you didn't request this, you can ignore this email.</p>
</div>`.trim();
}

export async function sendVerificationEmail(config, to, verifyUrl) {
  const html = renderAccountEmail({
    heading: 'Confirm your email',
    bodyHtml: `
      <p style="font-size:14px;line-height:1.6">Click below to confirm <b>${esc(to)}</b> as your MonSys sign-in email.</p>
      <a href="${esc(verifyUrl)}" style="display:inline-block;margin-top:8px;background:#111827;color:#fff;text-decoration:none;padding:10px 18px;border-radius:8px;font-size:13px;font-weight:600">Confirm email</a>
      <p style="color:#9CA3AF;font-size:11px;margin-top:16px">Or paste this link into your browser:<br>${esc(verifyUrl)}</p>
    `
  });
  return send(config, to, 'Confirm your MonSys email', html);
}

export async function sendPasswordResetCode(config, to, code) {
  const html = renderAccountEmail({
    heading: 'Reset your password',
    bodyHtml: `
      <p style="font-size:14px;line-height:1.6">Enter this code in MonSys to set a new password. It expires in 2 minutes.</p>
      <div style="font-size:28px;font-weight:700;letter-spacing:.08em;background:#F7F8FA;border-radius:10px;padding:14px 18px;display:inline-block;margin-top:6px">${esc(code)}</div>
    `
  });
  return send(config, to, 'MonSys password reset code', html);
}
