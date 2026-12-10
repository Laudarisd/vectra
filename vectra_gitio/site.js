// Small interactions for the Vectra landing page. The page works without this file.
(() => {
  const panel = document.getElementById('demoPanel');
  if (panel) {
    const permission = document.getElementById('demoPermission');
    const placeholder = document.getElementById('demoPlaceholder');
    const placeholders = {
      agent: 'Tell Vectra what to build, edit, create, delete, run, or test…',
      ask: 'Ask Vectra a question about your code…',
      selection: 'Select code in the editor, then ask Vectra to check it…'
    };

    permission.addEventListener('click', () => {
      const full = panel.dataset.permission !== 'full';
      panel.dataset.permission = full ? 'full' : 'ask';
      panel.dataset.approved = 'false';
      permission.setAttribute('aria-pressed', String(full));
      permission.firstChild.textContent = full ? 'Full permission ' : 'Ask me ';
    });

    document.getElementById('demoApprove').addEventListener('click', () => { panel.dataset.approved = 'true'; });
    document.getElementById('demoReset').addEventListener('click', () => { panel.dataset.approved = 'false'; });

    panel.querySelectorAll('.tab').forEach((tab) => {
      tab.addEventListener('click', () => {
        panel.querySelectorAll('.tab').forEach((other) => {
          const active = other === tab;
          other.classList.toggle('is-active', active);
          other.setAttribute('aria-pressed', String(active));
        });
        panel.dataset.mode = tab.dataset.mode;
        placeholder.textContent = placeholders[tab.dataset.mode];
      });
    });
  }

  document.querySelectorAll('.copy').forEach((button) => {
    button.addEventListener('click', async () => {
      try {
        await navigator.clipboard.writeText(button.dataset.copy);
        button.textContent = 'Copied';
      } catch {
        button.textContent = 'Select and copy';
      }
      setTimeout(() => { button.textContent = 'Copy'; }, 1600);
    });
  });
})();
