// The login gate's browser code, served directly from the active theme.
(() => {
  const form = document.getElementById('auth-form');
  const error = document.getElementById('auth-err');
  const submit = document.getElementById('auth-btn');
  const password = document.getElementById('auth-password');
  const visibility = document.getElementById('password-visibility');

  visibility.addEventListener('click', () => {
    const show = password.type === 'password';
    password.type = show ? 'text' : 'password';
    visibility.setAttribute('aria-pressed', String(show));
    visibility.setAttribute('aria-label', show ? visibility.dataset.hide : visibility.dataset.show);
    visibility.title = visibility.getAttribute('aria-label');
    document.getElementById('password-shown').hidden = !show;
    document.getElementById('password-hidden').hidden = show;
  });

  form.addEventListener('submit', (event) => {
    event.preventDefault();
    submit.disabled = true;
    error.textContent = '';
    const totp = document.getElementById('auth-totp');
    const remember = document.getElementById('auth-remember');
    const next = document.getElementById('auth-next');
    fetch(new URL(form.action, location.href), {
      method: 'POST',
      credentials: 'same-origin',
      headers: { 'content-type': 'application/json', accept: 'application/json' },
      body: JSON.stringify({ password: password.value, totp: totp?.value ?? '', next: next.value, remember: remember.checked }),
    })
      .then((response) => response.json())
      .then((body) => {
        if (body.ok) {
          location.assign(body.next || form.dataset.home);
          return;
        }
        submit.disabled = false;
        error.textContent = body.error || form.dataset.error || 'Sign-in failed';
      })
      .catch(() => {
        submit.disabled = false;
        error.textContent = form.dataset.error || 'Sign-in failed';
      });
  });
})();
