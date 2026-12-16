/* KlickPint — DMCA takedown form. Sends the notice through the contact
   endpoint (topic "copyright"), so it is emailed to support and kept in the
   admin inbox like any other message. */
'use strict';

(function dmcaForm() {
  const form = document.getElementById('dmcaForm');
  if (!form) return;

  const $ = (id) => document.getElementById(id);
  const started = Date.now();          // the server ignores forms sent in under 3 seconds
  const submit = form.querySelector('.btn-submit');

  // Messages in the page's language. The notice itself stays in English,
  // because that is what the support inbox reads.
  const PT = (document.documentElement.lang || '').toLowerCase().startsWith('pt');
  const M = PT ? {
    name   : 'Digite seu nome jurídico completo.',
    email  : 'Digite um e-mail válido.',
    work   : 'Descreva a obra protegida por direitos autorais.',
    urls   : 'Informe pelo menos um link do Pinterest (pinterest.com/pin/… ou pin.it/…).',
    checks : 'As duas declarações precisam ser confirmadas para a notificação ser válida.',
    long   : 'A notificação está muito longa. Encurte a lista de links ou os detalhes, ou escreva para support@klickpint.online.',
    failed : 'Não foi possível enviar a notificação. Escreva para support@klickpint.online.',
    offline: 'Não foi possível conectar ao servidor. Verifique sua internet ou escreva para support@klickpint.online.',
    sending: 'Enviando…',
    done   : '<div class="cf-done show" role="status"><h2>Notificação recebida</h2>'
      + '<p>Obrigado. Sua notificação foi enviada para a nossa caixa de suporte. Analisamos notificações em 2 a 5 dias úteis e responderemos para <strong></strong>.</p></div>',
  } : {
    name   : 'Please enter your full legal name.',
    email  : 'Please enter a valid email address.',
    work   : 'Please describe the copyrighted work.',
    urls   : 'Please list at least one Pinterest link (pinterest.com/pin/… or pin.it/…).',
    checks : 'Both statements must be confirmed for a valid notice.',
    long   : 'The notice is too long. Please shorten the URL list or details, or email support@klickpint.online.',
    failed : 'The notice could not be sent. Please email support@klickpint.online instead.',
    offline: 'Could not reach the server. Check your connection, or email support@klickpint.online.',
    sending: 'Sending…',
    done   : '<div class="cf-done show" role="status"><h2>Notice received</h2>'
      + '<p>Thank you. Your notice has been sent to our support inbox. We review notices within 2–5 business days and will reply to <strong></strong>.</p></div>',
  };

  const status = document.createElement('div');
  status.className = 'cf-status';
  status.setAttribute('role', 'alert');
  form.prepend(status);

  // Hidden honeypot field, same as the contact form.
  const hp = document.createElement('div');
  hp.className = 'cf-hp';
  hp.setAttribute('aria-hidden', 'true');
  hp.innerHTML = '<label for="dmcaWebsite">Website</label><input id="dmcaWebsite" type="text" tabindex="-1" autocomplete="off">';
  form.appendChild(hp);

  function fail(msg, field) {
    status.textContent = msg;
    status.classList.add('show');
    form.querySelectorAll('[aria-invalid]').forEach((el) => el.removeAttribute('aria-invalid'));
    if (field) { field.setAttribute('aria-invalid', 'true'); field.focus(); }
  }

  form.addEventListener('submit', async (e) => {
    e.preventDefault();
    status.classList.remove('show');

    const v = (id) => $(id).value.trim();
    const name = v('fname'), email = v('femail'), work = v('fwork'), urls = v('furls');
    if (!name) return fail(M.name, $('fname'));
    if (!/^[^\s@]+@[^\s@]+\.[a-z]{2,}$/i.test(email)) return fail(M.email, $('femail'));
    if (!work) return fail(M.work, $('fwork'));
    if (!/(pinterest\.[a-z.]+|pin\.it)\//i.test(urls)) return fail(M.urls, $('furls'));
    if (!$('chk1').checked || !$('chk2').checked) return fail(M.checks, $('chk1').checked ? $('chk2') : $('chk1'));

    const message = [
      'DMCA TAKEDOWN NOTICE',
      `Name (signature): ${name}`,
      `Email: ${email}`,
      v('forg') ? `Organization: ${v('forg')}` : null,
      v('fphone') ? `Phone: ${v('fphone')}` : null,
      '',
      `Copyrighted work: ${work}`,
      '',
      'Infringing Pinterest URL(s):',
      urls,
      v('fdetails') ? `\nAdditional details:\n${v('fdetails')}` : null,
      '',
      '[x] Good-faith belief that the use is not authorized by the copyright owner, its agent, or the law.',
      '[x] Under penalty of perjury, the information is accurate and the sender is the owner or authorized to act for the owner.',
    ].filter((l) => l !== null).join('\n');

    if (message.length > 3000) return fail(M.long, $('fdetails'));

    submit.disabled = true;
    const label = submit.textContent;
    submit.textContent = M.sending;
    try {
      const wait = 3200 - (Date.now() - started);
      if (wait > 0) await new Promise((r) => setTimeout(r, wait));
      const firstUrl = (urls.match(/https?:\/\/\S+/) || [''])[0];
      const res = await fetch('/api/contact', {
        method : 'POST',
        headers: { 'Content-Type': 'application/json' },
        body   : JSON.stringify({ name, email, topic: 'copyright', pin: firstUrl, message, website: $('dmcaWebsite').value, t: started }),
      });
      let json = {};
      try { json = await res.json(); } catch (_) {}
      if (!res.ok || !json.success) return fail(PT ? M.failed : json.error || M.failed);

      form.innerHTML = M.done;
      form.querySelector('strong').textContent = email;
      form.scrollIntoView({ behavior: 'smooth', block: 'center' });
    } catch (_) {
      fail(M.offline);
    } finally {
      if (submit.isConnected) { submit.disabled = false; submit.textContent = label; }
    }
  });
})();
