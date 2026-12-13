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
  esc, fail, money,
  toast
} from "../ui/format.js";
import {
  on, setView,
  startRender
} from "../core/navigation.js";
import {
  modal
} from "../ui/dialogs.js";
import {
  photoViewer
} from "../ui/photo-viewer.js";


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
  // Пока покупка закрыта, оставляем цену для тех, кто копит звёзды.
  const bottom = item.owned
    ? '<div class="shop-price">Куплено</div>'
    : !purchasesOpen
    ? '<div class="shop-price">' + item.price + ' ' + tabIcon('star') + '<span class="sr-only"> звёзд</span></div>'
    : '<button class="btn btn--small' + (item.affordable ? '' : ' btn--ghost') +
      '" data-buy-item="' + item.id + '" style="margin-top:var(--space-8);width:100%"' + (item.affordable ? '' : ' disabled') + '>Купить за ' + item.price + ' ⭐</button>';
  // У вещи со снимками картинка открывается на весь экран — рассмотреть,
  // за что отдаёшь звёзды. У образа этого не нужно: его и так примеряют.
  const photos = item.photos || [];
  return (
    '<div class="ozon-card">' +
    (photos.length ? '<button type="button" class="ozon-card__img" data-token-photos="' + esc(item.id) + '" aria-label="Посмотреть фотографии: ' + esc(item.label) + '">' : '<div class="ozon-card__img">') +
    (photos.length
      ? '<img src="' + esc(photos[0]) + '" alt="' + esc(item.label) + '" class="ozon-card__photo" loading="lazy" decoding="async">'
      : item.image
      ? '<img src="' + esc(item.preview || item.image) + '" alt="" loading="lazy" decoding="async" style="width:100%;height:100%;object-fit:contain' + (item.owned ? '' : ';filter:grayscale(.3)') + '">'
      : '🎁') +
    (photos.length ? '</button>' : '</div>') +
    '<div class="ozon-card__title">' + esc(item.label) + '</div>' +
    '<div class="ozon-card__rating">' + esc(item.description) + '</div>' +
    bottom +
    '</div>'
  );
}

async function shopTokensBody() {
  if (!state.shopFilter) state.shopFilter = TOKEN_FILTERS[0][0];
  const data = await api('/shop');
  const filterTabs = '<div class="chips" data-glass-segments="shop-token-filter" role="group" aria-label="Категория товаров за звёзды">' +
    TOKEN_FILTERS.map((f) => '<button type="button" class="chip' + (state.shopFilter === f[0] ? ' chip--active' : '') +
      '" aria-pressed="' + (state.shopFilter === f[0]) + '" data-shop-filter="' + f[0] + '">' + f[1] + '</button>').join('') + '</div>';
  const cards = filter => data.items.filter(item => item.kind === filter)
    .map(item => tokenCard(item, data.purchases_open)).join('') || '<p class="empty">В этой категории пока нет товаров</p>';
  return {
    html: filterTabs + '<div class="shop-balance">' +
      '<strong>' + tabIcon('star') + '<span class="sr-only">Баланс в звёздах </span>' + esc(data.stars) + '</strong>' +
      (data.purchases_open ? '' : '<span>' + esc(data.closed_hint || 'Покупка за звёзды пока недоступна') + '</span>') +
      '</div><div class="ozon-grid">' + cards(state.shopFilter) + '</div>',
    cards: data.purchases_open ? null : cards,
    wire: grid => {
      on('[data-token-photos]', 'click', (event) => {
        const found = data.items.find((i) => String(i.id) === event.currentTarget.dataset.tokenPhotos);
        if (found) photoViewer(found.photos.map((url) => ({url,description:found.label})), 0, event.currentTarget);
      }, grid);
      on('[data-buy-item]', 'click', async (event) => {
        const itemId = event.currentTarget.dataset.buyItem;
        try {
          await api('/shop/' + itemId + '/buy', { method: 'POST' });
          if (grid.closest('#view')) {
            toast('Покупка совершена');
            startRender(renderShop);
          }
        } catch (error) { if (grid.closest('#view')) fail(error); }
      }, grid);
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
  const tag = photos.length ? 'button' : 'a';
  const attrs = photos.length
    ? ' type="button" aria-haspopup="dialog" data-merch="' + esc(item.id) + '"'
    : ' href="' + esc(item.url) + '" target="_blank" rel="noopener" data-ext="' + esc(item.url) + '"';
  return (
    '<' + tag + ' class="ozon-card"' + attrs + '>' +
    '<span class="ozon-card__img">' +
    (photos.length
      ? '<img src="' + esc(photos[0]) + '" alt="" class="ozon-card__photo" loading="lazy" decoding="async">'
      : '<span aria-hidden="true">' + item.icon + '</span>') +
    (item.sample ? '<span class="ozon-card__discount ozon-card__discount--sample">образец</span>'
      : discountPct ? '<span class="ozon-card__discount">-' + discountPct + '%</span>' : '') + '</span>' +
    '<span class="ozon-card__price">' +
    '<span class="ozon-card__price-now">' + (item.price == null ? esc(item.shop) : money(item.price * 100)) + '</span>' +
    (item.oldPrice ? '<span class="ozon-card__price-old">' + money(item.oldPrice * 100) + '</span>' : '') +
    '</span>' +
    '<span class="ozon-card__title">' + esc(item.title) + '</span>' +
    '<span class="ozon-card__rating">' + foot + '</span>' +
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
      '<img src="' + esc(src) + '" alt="' + esc(item.title) + ' — снимок ' + (i + 1) + '" class="merch-shots__img" loading="lazy" decoding="async">').join('') +
    '</div>' +
    '<div class="card">' +
    '<div class="row"><div class="row__main">Цена</div><div class="row__side">' + money(item.price * 100) + '</div></div>' +
    '<div class="row"><div class="row__main">Посадка</div><div class="row__side">' + esc(item.fit) + '</div></div>' +
    '<div class="row"><div class="row__main">Состав</div><div class="row__side">' + esc(item.fabric) + '</div></div>' +
    '<div class="row"><div class="row__main">Цвет</div><div class="row__side">' + esc(item.color) + '</div></div>' +
    '<div class="row"><div class="row__main">Магазин</div><div class="row__side">' + esc(item.shop) + '</div></div>' +
    '</div>' +
    '<div class="btn-row"><button class="btn" id="merchOpen">В магазин</button></div>',
    () => {
      document.getElementById('merchOpen').onclick = () => {
        if (tg && typeof tg.openLink === 'function') tg.openLink(item.url);
        else window.open(item.url, '_blank', 'noopener');
      };
    });
}

function shopRublesBody() {
  if (!state.shopFilter) state.shopFilter = RUBLE_FILTERS[0][0];
  const filterTabs = '<div class="chips" data-glass-segments="shop-ruble-filter" role="group" aria-label="Категория товаров за рубли">' +
    RUBLE_FILTERS.map((f) => '<button type="button" class="chip' + (state.shopFilter === f[0] ? ' chip--active' : '') +
      '" aria-pressed="' + (state.shopFilter === f[0]) + '" data-shop-filter="' + f[0] + '">' + f[1] + '</button>').join('') + '</div>';
  const filtered = RUBLE_MERCH.filter((item) => item.category === state.shopFilter);
  const samples = filtered.filter((item) => item.sample).length;
  return {
    // Пока настоящих товаров мало, честнее сказать, сколько тут образцов,
    // чем объявлять ненастоящим весь раздел: одна карточка уже живая.
    html: (samples
      ? '<div class="empty">Помеченные «образец» — пример вёрстки: цены и ссылки у них ненастоящие</div>'
      : '') +
      filterTabs + '<div class="ozon-grid">' + filtered.map(rubleMerchCard).join('') + '</div>',
    wire: () => {
      // Внутри Телеграма обычная ссылка в новой вкладке открывается не
      // всегда — у мини-приложения для этого свой вызов.
      on('[data-ext]', 'click', (event) => {
        if (!tg || typeof tg.openLink !== 'function') return;
        event.preventDefault();
        tg.openLink(event.currentTarget.dataset.ext);
      });
    },
  };
}

async function renderShop(gen) {
  if (!state.shopTab) state.shopTab = 'tokens';
  const tabsHtml = '<div class="chips" data-glass-segments="shop-currency" role="group" aria-label="Оплата в магазине">' +
    '<button type="button" class="chip' + (state.shopTab === 'tokens' ? ' chip--active' : '') + '" aria-pressed="' + (state.shopTab === 'tokens') + '" data-shop-tab="tokens">За звёзды</button>' +
    '<button type="button" class="chip' + (state.shopTab === 'rubles' ? ' chip--active' : '') + '" aria-pressed="' + (state.shopTab === 'rubles') + '" data-shop-tab="rubles">Рубли</button>' +
    '</div>';
  const body = state.shopTab === 'tokens' ? await shopTokensBody() : shopRublesBody();
  const focus = document.activeElement?.closest('[data-shop-tab],[data-shop-filter]');
  const focusGroup = focus?.hasAttribute('data-shop-tab') ? 'data-shop-tab' : 'data-shop-filter';
  setView((state.cabinetMode === 'personal' ? '<header class="shop-header"><button class="btn-icon" data-section-go="profile" aria-label="Вернуться в профиль" title="В профиль">' + tabIcon('arrowLeft') + '</button><h1>Магазин</h1></header>' : '') + '<div class="shop-catalogue">' + tabsHtml + body.html + '</div>', gen);
  if (focus && !focus.isConnected && document.activeElement === document.body) {
    document.querySelector('#view [' + focusGroup + '][aria-pressed="true"]')?.focus({preventScroll:true});
  }
  // These are local selections, not submissions. Temporarily disabling the
  // clicked button would drop keyboard focus before the next render starts.
  const catalogue = document.querySelector('#view .shop-catalogue');
  const grid = catalogue.querySelector('.ozon-grid');
  catalogue.addEventListener('click', event => {
    const button = event.target.closest('button[data-shop-tab], button[data-shop-filter], button[data-merch]');
    if (!button || button.closest('.page-ghost')) return;
    const {shopTab, shopFilter, merch} = button.dataset;
    if (merch) {
      const item = RUBLE_MERCH.find(candidate => candidate.id === merch);
      if (item) merchModal(item);
      return;
    }
    if (shopTab) {
      if (state.shopTab === shopTab) return;
      state.shopTab = shopTab;
      state.shopFilter = null;
    } else {
      if (state.shopFilter === shopFilter) return;
      state.shopFilter = shopFilter;
      // The response contains both categories. Reuse it only inside the
      // currently mounted catalogue, never across navigation or purchases.
      if (body.cards) {
        for (const option of catalogue.querySelectorAll('[data-shop-filter]')) {
          const selected = option === button;
          option.classList.toggle('chip--active', selected);
          option.setAttribute('aria-pressed', String(selected));
        }
        grid.innerHTML = body.cards(shopFilter);
        body.wire(grid);
        return;
      }
    }
    startRender(renderShop);
  });
  body.wire(grid);
}

export {
  renderShop
};
