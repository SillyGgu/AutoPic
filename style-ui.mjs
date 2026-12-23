import { folderBox, emptyFolder, groupByFolder } from './folders.mjs';

// 설정 화면과 빠른 패널이 함께 쓰는 그림체 표시. 이름은 항상 textContent로만 넣는다.
export function el(tag, className = '', text) {
    const node = document.createElement(tag);
    if (className) node.className = className;
    if (text !== undefined) node.textContent = text;
    return node;
}

export function icon(name) {
    const node = el('i', `fa-solid ${name}`);
    node.setAttribute('aria-hidden', 'true');
    return node;
}

/** Skips identical renders so keyboard focus and scrolling survive unrelated saves. */
function changed(root, state) {
    const signature = JSON.stringify(state);
    if (root.dataset.apSignature === signature) return false;
    root.dataset.apSignature = signature;
    return true;
}

export function styleStateText(view) {
    if (!view.active) return '선택한 그림체 없음';
    return view.modified ? `${view.active.name} · 수정됨` : view.active.name;
}

/** 한 줄 선택칸. 목록은 접혀 있고, 그림이 필요한 사람만 옆의 버튼으로 연다. */
export function renderStylePicker(root, view, { onPick, onClear, onGallery }) {
    if (!root || !changed(root, [view.folders.map(({ id, name }) => [id, name]), view.styles.map(({ id, name, folder }) => [id, name, folder]), view.active?.id, view.modified, view.direct])) return;
    const focused = root.contains(document.activeElement) ? document.activeElement.className : '';
    const head = el('div', 'ap-picker-head'), row = el('div', 'ap-picker-row');
    head.append(el('span', 'ap-picker-label', '그림체'));
    if (view.active) {
        const chip = el('span', `ap-chip ${view.modified ? 'is-warn' : 'is-on'}`);
        chip.append(icon(view.modified ? 'fa-pen' : 'fa-check'), document.createTextNode(view.modified ? '수정됨' : '적용됨'));
        head.append(chip);
    }
    const select = el('select', 'ap-input ap-style-select');
    select.setAttribute('aria-label', '그림체');
    if (view.direct || !view.active) select.add(new Option(view.styles.length ? '선택 안 함' : '저장한 그림체 없음', ''));
    for (const { folder, items } of groupByFolder(view.styles, view.folders)) {
        if (!items.length) continue;
        const target = folder ? el('optgroup') : select;
        if (folder) { target.label = folder.name; select.append(target); }
        target.append(...items.map(style => new Option(style.name, style.id)));
    }
    select.value = view.active?.id ?? '';
    select.disabled = !view.styles.length;
    select.addEventListener('change', () => select.value ? onPick(select.value) : onClear());
    row.append(select);
    if (view.direct) {
        const list = el('button', 'ap-icon-button ap-gallery-button');
        list.type = 'button';
        list.title = '그림으로 보고 고르기';
        list.setAttribute('aria-label', list.title);
        list.disabled = !view.styles.length;
        list.append(icon('fa-images'));
        list.addEventListener('click', onGallery);
        row.append(list);
    }
    root.replaceChildren(head, row);
    if (focused) root.querySelector(`.${focused.trim().split(/\s+/).at(-1)}`)?.focus();
}

const SORTS = {
    saved: ['저장한 순', () => 0],
    recent: ['최근에 쓴 순', (a, b) => (b.usedAt || 0) - (a.usedAt || 0)],
    name: ['이름순', (a, b) => a.name.localeCompare(b.name, 'ko')],
};

/**
 * 그림으로 보는 그림체 목록. 맨 위에 지금 쓰는 그림체, 그 아래 그림이 있는 것은 카드로,
 * 그림이 없는 것은 한 줄 목록으로 보여 준다. 폴더는 접을 수 있는 한 줄로 묶는다.
 */
export function createStyleGallery({ getView, sort = 'saved', onSort, onPick, onClear, onCover, onBroken, folders }) {
    const root = el('div', 'ap-gallery'), hero = el('div'), toolbar = el('div', 'ap-gallery-tools'), list = el('div');
    const search = el('input', 'ap-input'), order = el('select', 'ap-input');
    const broken = new Set();
    search.type = 'search';
    search.placeholder = '그림체 찾기';
    search.setAttribute('aria-label', '그림체 찾기');
    order.setAttribute('aria-label', '정렬');
    for (const [value, [label]] of Object.entries(SORTS)) order.add(new Option(label, value));
    order.value = SORTS[sort] ? sort : 'saved';
    const addFolder = el('button', 'ap-button', '새 폴더');
    addFolder.type = 'button';
    addFolder.prepend(icon('fa-folder-plus'));
    addFolder.addEventListener('click', () => void folders.add());
    toolbar.append(search, order, addFolder);
    root.append(hero, toolbar, list);

    const imageOf = style => [style.cover, style.lastImage].find(src => src && !broken.has(src)) || '';
    const picture = src => {
        const image = el('img');
        image.alt = '';
        image.loading = 'lazy';
        image.decoding = 'async';
        image.addEventListener('error', () => { broken.add(src); onBroken(src); render(); }, { once: true });
        image.src = src;
        return image;
    };
    const action = (className, label, name, handler) => {
        const node = el('button', className);
        node.type = 'button';
        node.title = label;
        node.setAttribute('aria-label', label);
        node.append(icon(name));
        node.addEventListener('click', handler);
        return node;
    };
    const textButton = (label, handler) => {
        const node = el('button', 'ap-button', label);
        node.type = 'button';
        node.addEventListener('click', handler);
        return node;
    };

    function renderHero(view) {
        const style = view.styles.find(item => item.id === view.active?.id);
        hero.className = style ? 'ap-hero' : 'ap-hero is-empty';
        if (!style) { hero.replaceChildren(el('p', 'ap-help', '지금 고른 그림체가 없습니다. 아래에서 골라 주세요.')); return; }
        const src = imageOf(style), info = el('div', 'ap-hero-info'), buttons = el('div', 'ap-button-row');
        info.append(el('span', 'ap-hero-label', view.modified ? '사용 중 · 수정됨' : '사용 중'), el('strong', 'ap-hero-name', style.name));
        const facts = [style.width && style.height && `${style.width} × ${style.height}`, style.steps && `${style.steps} Steps`].filter(Boolean);
        if (facts.length) info.append(el('span', 'ap-hero-facts', facts.join(' · ')));
        if (style.summary) info.append(el('p', 'ap-hero-tags', style.summary));
        buttons.append(textButton(src ? '표지 바꾸기' : '표지 고르기', () => onCover(style.id)), textButton('선택 해제', onClear));
        info.append(buttons);
        hero.replaceChildren(...(src ? [picture(src)] : []), info);
    }

    function card(style, selected) {
        const cell = el('div', 'ap-gallery-card'), pick = el('button', 'ap-gallery-pick');
        pick.type = 'button';
        pick.setAttribute('aria-pressed', String(selected));
        pick.append(picture(imageOf(style)), el('span', 'ap-gallery-name', style.name));
        if (selected) { const mark = el('span', 'ap-gallery-check'); mark.append(icon('fa-check')); pick.append(mark); }
        pick.addEventListener('click', () => onPick(style.id));
        cell.append(pick, action('ap-cover-button', `${style.name} 표지 바꾸기`, 'fa-image', () => onCover(style.id)));
        return cell;
    }

    function row(style, selected) {
        const line = el('div', 'ap-gallery-row'), pick = el('button', 'ap-gallery-line');
        pick.type = 'button';
        pick.setAttribute('aria-pressed', String(selected));
        pick.append(el('strong', '', style.name), el('small', '', style.summary || '태그 없음'));
        pick.addEventListener('click', () => onPick(style.id));
        line.append(pick, action('ap-text-button', `${style.name} 표지 고르기`, 'fa-image', () => onCover(style.id)));
        return line;
    }

    function render() {
        const view = getView(), query = search.value.trim().toLocaleLowerCase();
        renderHero(view);
        toolbar.hidden = !view.styles.length;
        addFolder.hidden = !view.direct;
        const shown = view.styles.filter(style => !query || style.name.toLocaleLowerCase().includes(query)).sort(SORTS[order.value][1]);
        const isActive = style => style.id === view.active?.id;
        const fill = (target, styles) => {
            const withImage = styles.filter(imageOf), without = styles.filter(style => !imageOf(style));
            if (withImage.length) { const grid = el('div', 'ap-gallery-grid'); grid.append(...withImage.map(style => card(style, isActive(style)))); target.append(grid); }
            if (without.length) { const rows = el('div', 'ap-gallery-rows'); rows.append(...without.map(style => row(style, isActive(style)))); target.append(rows); }
        };
        list.replaceChildren();
        for (const { folder, items } of groupByFolder(shown, view.folders)) {
            if (!folder) {
                if (items.length && view.folders.length) list.append(el('div', 'ap-mini-title', '폴더 없음'));
                fill(list, items);
            } else if (items.length || !query) {
                const { box, body } = folderBox({ folder, count: items.length, folders, forceOpen: !!query, note: items.some(isActive) ? '사용 중' : '' });
                if (items.length) fill(body, items);
                else body.append(emptyFolder(folder, folders, '그림체 고르기'));
                list.append(box);
            }
        }
        if (!shown.length) list.append(el('p', 'ap-empty', '찾는 그림체가 없습니다.'));
        else if (shown.some(style => !imageOf(style))) list.append(el('p', 'ap-help', '그림이 없는 그림체는 처음 그린 그림이 자동으로 표지가 됩니다.'));
    }

    search.addEventListener('input', render);
    order.addEventListener('change', () => { onSort(order.value); render(); });
    render();
    return { root, render };
}

/** ST 테마가 h3을 꾸미는 경우가 많아 제목도 자체 요소로 만든다. */
export function dialogTitle(text) {
    const node = el('div', 'ap-dialog-title', text);
    node.setAttribute('role', 'heading');
    node.setAttribute('aria-level', '3');
    return node;
}
