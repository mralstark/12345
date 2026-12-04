


const vkMini = window.CabinetVK || null;
const tg = !vkMini && new URLSearchParams(location.search).get('web') !== '1' && window.Telegram && window.Telegram.WebApp;

export {
  tg,
  vkMini
};
