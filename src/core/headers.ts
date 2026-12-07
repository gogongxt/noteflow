// The security headers of every response: the preview server sends them,
// gen-nginx writes them into the snippet production includes.
//
// Permissions-Policy denies only what the site provably never uses. The
// embedded video players need fullscreen, encrypted-media and
// picture-in-picture, and a parent policy of `feature=()` takes those from a
// frame too.
export function securityHeaders(csp: string): Record<string, string> {
  return {
    'Content-Security-Policy': csp,
    'X-Content-Type-Options': 'nosniff',
    'X-Frame-Options': 'DENY',
    'Referrer-Policy': 'strict-origin-when-cross-origin',
    'Permissions-Policy': [
      'camera=()',
      'microphone=()',
      'geolocation=()',
      'display-capture=()',
      'clipboard-read=()',
      'payment=()',
      'usb=()',
      'serial=()',
      'hid=()',
      'midi=()',
      'gamepad=()',
      'screen-wake-lock=()',
      'idle-detection=()',
      'window-management=()',
      'publickey-credentials-get=()',
      'browsing-topics=()',
      'accelerometer=()',
      'gyroscope=()',
      'magnetometer=()',
    ].join(', '),
    'Cross-Origin-Opener-Policy': 'same-origin',
    // same-site: nothing third-party embeds this site's files, a sibling
    // subdomain still may.
    'Cross-Origin-Resource-Policy': 'same-site',
    'Origin-Agent-Cluster': '?1',
  };
}
