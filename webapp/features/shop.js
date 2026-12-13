import {
  tg
} from "../platform/host.js";
import {
  state,
  tabIcon
} from "../app.js";
import {
  api
} from "../core/http.js";
import {
  esc, fail,
  toast
} from "../ui/format.js";
import {
  on, setView,
  startRender
} from "../core/navigation.js";
import {
  closeModal,
  modal
} from "../ui/dialogs.js";
import {
  photoViewer
} from "./people.js";


// --- Магазин (геймификация, MVP) --------------------------------------

// Товары за рубли, ведущие на внешний магазин. Настоящие стоят первыми и
// ведут на живую карточку товара; помеченные sample — образцы вёрстки,
// оставшиеся с тех пор, когда настоящих не было ни одного: у них
// выдуманные цены, отзывы и ссылка на главную страницу магазина.
// Отзывы и рейтинг есть только у образцов — у настоящего товара мы их не
// придумываем, вместо них подписан магазин, куда ведёт ссылка.
const RUBLE_MERCH = [
  { id: 's-nami-bog', category: 'clothing', icon: '👕', title: 'Футболка «С нами Бог!»',
    price: 4990, oldPrice: null, shop: 'tsargrad.shop',
    fit: 'Обычная посадка', fabric: '100% хлопок', color: 'Чёрная',
    // Первой — спина: на ней вся печать, ради неё футболку и берут.
    // Дальше перёд и бирка. Снимки лежат в webapp/merch/.
    photos: ['/static/merch/s-nami-bog-1.jpg', '/static/merch/s-nami-bog-2.jpg', '/static/merch/s-nami-bog-3.jpg'],
    url: 'https://tsargrad.shop/catalogue/futbolki/futbolka-s-nami-bog' },
  { id: 'georgiy', category: 'clothing', icon: '👕', title: 'Футболка «св. Георгий Победоносец»',
    price: 4990, oldPrice: null, shop: 'tsargrad.shop',
    fit: 'Оверсайз', fabric: '100% хлопок', color: 'Серая',
    // Перёд с иконой первым, потом спина, потом два студийных снимка.
    photos: ['/static/merch/georgiy-1.jpg', '/static/merch/georgiy-2.jpg',
             '/static/merch/georgiy-3.jpg', '/static/merch/georgiy-4.jpg'],
    url: 'https://tsargrad.shop/catalogue/futbolki/futbolka-sv-georgii-pobedonosets' },
  { id: 'krest', category: 'clothing', icon: '👕', title: 'Футболка «Цареградский крест»',
    price: 4990, oldPrice: null, shop: 'tsargrad.shop',
    fit: 'Оверсайз', fabric: '95% хлопок, 5% эластан', color: 'Белая',
    photos: ['/static/merch/krest-1.jpg', '/static/merch/krest-2.jpg', '/static/merch/krest-3.jpg'],
    url: 'https://tsargrad.shop/catalogue/futbolki/futbolka-tsaregradskii-krest-lik-sv-georgiya-pobedonostsa' },
  // Образцы одежды убраны: рядом с настоящими футболками выдуманное худи со
  // ссылкой на главную Ozon выглядело обманом. В «Книгах» настоящих товаров
  // пока нет, там образцы остаются — и помечены как образцы.
  { id: 'ozon-books', category: 'books', icon: '📚', title: 'Книги на Ozon', price: null, shop: 'Ozon', fit: 'Подборка книг', fabric: 'Цена на странице магазина', url: 'https://ozon.ru/t/v0uWGiY' },
  { id: 'empire-malofeev', category: 'books', icon: '📖', title: 'Империя. Книга 1 — К. В. Малофеев', price: null, shop: 'Литрес', fit: 'Электронная книга', fabric: 'Цена на странице магазина', url: 'https://www.litres.ru/book/konstantin-malofeev/imperiya-kniga-1-66834413/' },
];
const RUBLE_FILTERS = [['clothing', 'Одежда'], ['books', 'Книги']];
const TOKEN_FILTERS = [['outfit', 'Скины'], ['physical', 'Мерч']];

function tokenCard(item, purchasesOpen) {
  // Пока покупка закрыта, вместо кнопки — цена и куда идти. Цену прячем
  // не зря: человек копит именно на неё, и убрать её значило бы отнять
  // смысл у звёзд, пока магазин настраивается.
  const bottom = item.owned
    ? '<div class="row__sub" style="margin-top:var(--space-8)">Куплено</div>'
    : !purchasesOpen
    ? '<div class="row__sub" style="margin-top:var(--space-8)">' + item.price + ' ⭐ · пока недоступно</div>'
    : '<button class="btn btn--small' + (item.affordable ? '' : ' btn--ghost') +
      '" data-buy-item="' + item.id + '" style="margin-top:var(--space-8);width:100%"' + (item.affordable ? '' : ' disabled') + '>Купить за ' + item.price + ' ⭐</button>';
  // У вещи со снимками картинка открывается на весь экран — рассмотреть,
  // за что отдаёшь звёзды. У образа этого не нужно: его и так примеряют.
  const photos = item.photos || [];
  return (
    '<div class="ozon-card">' +
    (photos.length ? '<button type="button" class="ozon-card__img" data-token-photos="' + esc(item.id) + '" aria-label="Посмотреть фотографии: ' + esc(item.label) + '">' : '<div class="ozon-card__img">') +
    (photos.length
      ? '<img src="' + esc(photos[0]) + '" alt="' + esc(item.label) + '" class="ozon-card__photo">'
      : item.image
      ? '<img src="' + item.image + '" alt="' + esc(item.label) + '" style="width:100%;height:100%;object-fit:contain' + (item.owned ? '' : ';filter:grayscale(.3)') + '">'
      : '🎁') +
    (photos.length ? '</button>' : '</div>') +
    '<div class="ozon-card__title">' + esc(item.label) + '</div>' +
    '<div class="ozon-card__rating">' + esc(item.description) + '</div>' +
    bottom +
    '</div>'
  );
}

async function shopTokensBody() {
  const data = await api('/shop');
  if (!state.shopFilter) state.shopFilter = TOKEN_FILTERS[0][0];
  const filterTabs = '<div class="chips" data-glass-segments="shop-token-filter" role="group" aria-label="Категория товаров за звёзды" style="margin-bottom:var(--space-12)">' +
    TOKEN_FILTERS.map((f) => '<button type="button" class="chip' + (state.shopFilter === f[0] ? ' chip--active' : '') +
      '" aria-pressed="' + (state.shopFilter === f[0]) + '" data-shop-filter="' + f[0] + '">' + f[1] + '</button>').join('') + '</div>';
  const filtered = data.items.filter((item) => item.kind === state.shopFilter);
  return {
    html: '<div class="card" style="text-align:center"><div class="card__title">Баланс</div><div style="font-size:22px">⭐ ' + data.stars + '</div></div>' +
      (data.purchases_open ? '' :
        '<div class="notice">' +
        '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round"><circle cx="12" cy="12" r="9"></circle><path d="M12 8v5M12 16v.01"></path></svg>' +
        '<div>' + esc(data.closed_hint || 'Покупка за звёзды пока недоступна') + '</div></div>') +
      filterTabs + '<div class="ozon-grid">' +
      filtered.map((item) => tokenCard(item, data.purchases_open)).join('') + '</div>',
    wire: () => {
      on('[data-shop-filter]', 'click', (event) => {
        state.shopFilter = event.currentTarget.dataset.shopFilter;
        startRender(renderShop);
      });
      on('[data-token-photos]', 'click', (event) => {
        const found = data.items.find((i) => String(i.id) === event.currentTarget.dataset.tokenPhotos);
        if (found) photoViewer(found.photos.map((url) => ({url,description:found.label})), 0, event.currentTarget);
      });
      on('[data-buy-item]', 'click', async (event) => {
        const itemId = event.currentTarget.dataset.buyItem;
        try {
          await api('/shop/' + itemId + '/buy', { method: 'POST' });
          toast('Покупка совершена');
          startRender(renderShop);
        } catch (error) { fail(error); }
      });
    },
  };
}

function rubleMerchCard(item) {
  const discountPct = item.oldPrice ? Math.round((1 - item.price / item.oldPrice) * 100) : null;
  // Подпись под ценой: у образца — выдуманный рейтинг, у настоящего товара
  // магазин и краткое описание. Отзывов у него нет, и рисовать их нечем.
  const foot = item.sample
    ? '★ ' + item.rating + ' · ' + item.reviews + ' отзывов'
    : esc(item.fit) + ' · ' + esc(item.fabric);
  const photos = item.photos || [];
  // У кого есть снимки — карточка открывает товар со всеми фотографиями,
  // у образца открывать нечего, он так и остаётся ссылкой наружу.
  const tag = photos.length ? 'div' : 'a';
  const attrs = photos.length
    ? ' data-merch="' + esc(item.id) + '"'
    : ' href="' + esc(item.url) + '" target="_blank" rel="noopener" data-ext="' + esc(item.url) + '"';
  return (
    '<' + tag + ' class="ozon-card"' + attrs + '>' +
    '<div class="ozon-card__img">' +
    (photos.length
      ? '<img src="' + esc(photos[0]) + '" alt="' + esc(item.title) + '" class="ozon-card__photo">'
      : item.icon) +
    (item.sample ? '<span class="ozon-card__discount ozon-card__discount--sample">образец</span>'
      : discountPct ? '<span class="ozon-card__discount">-' + discountPct + '%</span>' : '') + '</div>' +
    '<div class="ozon-card__price">' +
    '<span class="ozon-card__price-now">' + (item.price == null ? esc(item.shop) : item.price + ' ₽') + '</span>' +
    (item.oldPrice ? '<span class="ozon-card__price-old">' + item.oldPrice + ' ₽</span>' : '') +
    '</div>' +
    '<div class="ozon-card__title">' + esc(item.title) + '</div>' +
    '<div class="ozon-card__rating">' + foot + '</div>' +
    '</' + tag + '>'
  );
}

// Карточка товара: все снимки подряд, цена и одна кнопка — в магазин.
// Купить внутри приложения нельзя, деньги идут мимо нас, и делать вид, что
// покупка происходит здесь, было бы враньём.
function merchModal(item) {
  modal(item.title,
    '<div class="merch-shots">' +
    (item.photos || []).map((src, i) =>
      '<img src="' + esc(src) + '" alt="' + esc(item.title) + ' — снимок ' + (i + 1) + '" class="merch-shots__img">').join('') +
    '</div>' +
    '<div class="card">' +
    '<div class="row"><div class="row__main">Цена</div><div class="row__side">' + item.price + ' ₽</div></div>' +
    '<div class="row"><div class="row__main">Посадка</div><div class="row__side">' + esc(item.fit) + '</div></div>' +
    '<div class="row"><div class="row__main">Состав</div><div class="row__side">' + esc(item.fabric) + '</div></div>' +
    '<div class="row"><div class="row__main">Цвет</div><div class="row__side">' + esc(item.color) + '</div></div>' +
    '<div class="row"><div class="row__main">Магазин</div><div class="row__side">' + esc(item.shop) + '</div></div>' +
    '</div>' +
    '<div class="btn-row"><button class="btn" id="merchOpen">Открыть в магазине</button>' +
    '<button class="btn btn--ghost" id="merchClose">Закрыть</button></div>',
    () => {
      document.getElementById('merchClose').onclick = closeModal;
      document.getElementById('merchOpen').onclick = () => {
        if (tg && typeof tg.openLink === 'function') tg.openLink(item.url);
        else window.open(item.url, '_blank', 'noopener');
      };
    });
}

function shopRublesBody() {
  if (!state.shopFilter) state.shopFilter = RUBLE_FILTERS[0][0];
  const filterTabs = '<div class="chips" data-glass-segments="shop-ruble-filter" role="group" aria-label="Категория товаров за рубли" style="margin-bottom:var(--space-12)">' +
    RUBLE_FILTERS.map((f) => '<button type="button" class="chip' + (state.shopFilter === f[0] ? ' chip--active' : '') +
      '" aria-pressed="' + (state.shopFilter === f[0]) + '" data-shop-filter="' + f[0] + '">' + f[1] + '</button>').join('') + '</div>';
  const filtered = RUBLE_MERCH.filter((item) => item.category === state.shopFilter);
  const samples = filtered.filter((item) => item.sample).length;
  return {
    // Пока настоящих товаров мало, честнее сказать, сколько тут образцов,
    // чем объявлять ненастоящим весь раздел: одна карточка уже живая.
    html: (samples
      ? '<div class="empty" style="margin-bottom:var(--space-12)">Помеченные «образец» — пример вёрстки: цены и ссылки у них ненастоящие</div>'
      : '') +
      filterTabs + '<div class="ozon-grid">' + filtered.map(rubleMerchCard).join('') + '</div>',
    wire: () => {
      on('[data-shop-filter]', 'click', (event) => {
        state.shopFilter = event.currentTarget.dataset.shopFilter;
        startRender(renderShop);
      });
      // Внутри Телеграма обычная ссылка в новой вкладке открывается не
      // всегда — у мини-приложения для этого свой вызов.
      on('[data-ext]', 'click', (event) => {
        if (!tg || typeof tg.openLink !== 'function') return;
        event.preventDefault();
        tg.openLink(event.currentTarget.dataset.ext);
      });
      on('[data-merch]', 'click', (event) => {
        const found = RUBLE_MERCH.find((i) => i.id === event.currentTarget.dataset.merch);
        if (found) merchModal(found);
      });
    },
  };
}

async function renderShop(gen) {
  if (!state.shopTab) state.shopTab = 'tokens';
  const tabsHtml = '<div class="chips" data-glass-segments="shop-currency" role="group" aria-label="Оплата в магазине" style="margin-bottom:var(--space-12)">' +
    '<button type="button" class="chip' + (state.shopTab === 'tokens' ? ' chip--active' : '') + '" aria-pressed="' + (state.shopTab === 'tokens') + '" data-shop-tab="tokens">За звёзды</button>' +
    '<button type="button" class="chip' + (state.shopTab === 'rubles' ? ' chip--active' : '') + '" aria-pressed="' + (state.shopTab === 'rubles') + '" data-shop-tab="rubles">Рубли</button>' +
    '</div>';
  const body = state.shopTab === 'tokens' ? await shopTokensBody() : shopRublesBody();
  setView((state.cabinetMode === 'personal' ? '<header class="shop-header"><button class="btn-icon" data-section-go="profile" aria-label="Вернуться в профиль" title="В профиль">' + tabIcon('arrowLeft') + '</button><h1>Магазин</h1></header>' : '') + tabsHtml + body.html, gen);
  on('[data-shop-tab]', 'click', (event) => {
    state.shopTab = event.currentTarget.dataset.shopTab;
    state.shopFilter = null;
    startRender(renderShop);
  });
  body.wire();
}

export {
  renderShop
};
