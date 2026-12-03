const theme = document.querySelector('#theme');
const scheme = matchMedia('(prefers-color-scheme: dark)');
function apply() {
  document.documentElement.dataset.theme = theme.value === 'system' ? (scheme.matches ? 'dark' : 'light') : theme.value;
}
theme.addEventListener('change', apply);
scheme.addEventListener('change', apply);
for (const choice of document.querySelectorAll('[data-choice]')) {
  choice.onclick = () => document.querySelectorAll('[data-choice]').forEach(button => {
    button.setAttribute('aria-pressed', String(button === choice));
    button.classList.toggle('chip--active', button === choice);
  });
}
document.querySelector('#attachment').onclick = () => document.querySelector('dialog').showModal();
document.querySelector('#review').onsubmit = event => {
  event.preventDefault();
  document.querySelector('#status').textContent = 'Пример заполнен';
};
