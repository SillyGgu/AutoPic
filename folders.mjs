import { createAutopicId } from './id.mjs';
import { el, icon } from './style-ui.mjs';

// 그림체 목록과 캐릭터 외형이 함께 쓰는 폴더. 항목은 folder에 폴더 id만 기억하고,
// 폴더 목록은 [{ id, name, closed }]로 따로 저장한다. 항목의 원래 순서는 바꾸지 않는다.
const MAX_NAME = 40;

/** 폴더 순서대로 묶고, 폴더가 없거나 지워진 항목은 마지막 묶음(folder: null)에 넣는다. */
export function groupByFolder(items, folders) {
    const known = new Set(folders.map(folder => folder.id));
    return [
        ...folders.map(folder => ({ folder, items: items.filter(item => item.folder === folder.id) })),
        { folder: null, items: items.filter(item => !known.has(item.folder)) },
    ];
}

export function moveToFolder(item, folderId) {
    if (folderId) item.folder = folderId;
    else delete item.folder;
}

/**
 * getItems는 저장된 원본 항목을, describe(items)는 고르는 창에 보일 { name, image }를 같은 순서로 돌려준다.
 * pickItems({ folder, rows })는 고른 항목의 Set을, 취소하면 null을 돌려준다.
 */
export function createFolders({ getFolders, setFolders, getItems, describe, pickItems, askName, askConfirm, warn, changed }) {
    const find = id => getFolders().find(folder => folder.id === id);
    async function readName(title, current = '') {
        const name = String(await askName(title, current) || '').trim().slice(0, MAX_NAME);
        if (!name || name === current) return '';
        if (getFolders().some(folder => folder.name.toLocaleLowerCase() === name.toLocaleLowerCase() && folder.name !== current)) {
            warn('같은 이름의 폴더가 있습니다.');
            return '';
        }
        return name;
    }
    const api = {
        list: getFolders,
        create(name) {
            const folder = { id: createAutopicId(), name: name.slice(0, MAX_NAME), closed: false };
            setFolders([...getFolders(), folder]);
            return folder.id;
        },
        async add() {
            const name = await readName('새 폴더 이름');
            if (!name) return;
            const id = api.create(name);
            changed();
            if (getItems().length) await api.fill(id);
        },
        /** 이 폴더에 넣을 항목을 한꺼번에 고른다. 체크를 풀면 폴더에서 나온다. */
        async fill(id) {
            const items = getItems(), shown = describe(items);
            const picked = await pickItems({ folder: find(id), rows: items.map((item, index) => ({ item, ...shown[index], inside: item.folder === id, from: item.folder === id ? '' : find(item.folder)?.name ?? '' })) });
            if (!picked || !find(id)) return;
            for (const item of items) {
                if (picked.has(item)) moveToFolder(item, id);
                else if (item.folder === id) moveToFolder(item);
            }
            find(id).closed = false;
            changed();
        },
        async rename(id) {
            const name = await readName('폴더의 새 이름', find(id)?.name);
            if (!name || !find(id)) return;
            find(id).name = name;
            changed();
        },
        async remove(id) {
            const folder = find(id), inside = getItems().filter(item => item.folder === id);
            if (!folder || (inside.length && !await askConfirm(`폴더 ‘${folder.name}’을(를) 없앨까요? 안에 있는 ${inside.length}개는 지워지지 않고 폴더 밖으로 나옵니다.`))) return;
            for (const item of inside) moveToFolder(item);
            setFolders(getFolders().filter(item => item.id !== id));
            changed();
        },
        reorder(ids) {
            setFolders([...getFolders()].sort((a, b) => ids.indexOf(a.id) - ids.indexOf(b.id)));
            changed();
        },
        toggle(id) {
            const folder = find(id);
            folder.closed = !folder.closed;
            changed();
        },
    };
    return api;
}

/** 손잡이를 끌거나, 손잡이에서 위아래 화살표 키를 눌러 폴더 순서를 바꾼다. */
function sortHandle(box, folder, folders) {
    const handle = el('button', 'ap-text-button ap-folder-grip');
    handle.type = 'button';
    handle.dataset.grip = folder.id;
    handle.title = '끌어서 순서 바꾸기';
    handle.setAttribute('aria-label', `${folder.name}: 순서 바꾸기 (위아래 화살표 키)`);
    handle.append(icon('fa-grip-vertical'));
    const neighbor = up => {
        let node = box;
        do node = up ? node.previousElementSibling : node.nextElementSibling; while (node && !node.classList.contains('ap-folder'));
        return node;
    };
    const step = up => {
        const other = neighbor(up);
        if (!other) return false;
        // 끄는 중인 box를 떼었다 붙이면 포인터를 놓치므로 이웃을 옮긴다.
        if (up) box.after(other); else box.before(other);
        return true;
    };
    const save = () => folders.reorder([...box.parentElement.querySelectorAll(':scope > .ap-folder [data-folder]')].map(node => node.dataset.folder));
    let lastY = null, moved = false;
    handle.addEventListener('pointerdown', event => {
        if (event.button) return;
        event.preventDefault();
        handle.setPointerCapture(event.pointerId);
        lastY = event.clientY;
        moved = false;
        box.classList.add('is-sorting');
    });
    handle.addEventListener('pointermove', event => {
        if (lastY === null || event.clientY === lastY) return;
        const up = event.clientY < lastY;
        lastY = event.clientY;
        // 빨리 끌면 한 번에 여러 폴더를 지나간다.
        for (let other = neighbor(up); other; other = neighbor(up)) {
            const rect = other.getBoundingClientRect(), reach = Math.min(rect.height / 2, 22);
            if (up ? lastY >= rect.bottom - reach : lastY <= rect.top + reach) break;
            step(up);
            moved = true;
        }
        if (moved) box.firstElementChild.scrollIntoView({ block: 'nearest' });
    });
    const finish = () => {
        if (lastY === null) return;
        lastY = null;
        box.classList.remove('is-sorting');
        if (moved) save();
    };
    handle.addEventListener('pointerup', finish);
    handle.addEventListener('pointercancel', finish);
    handle.addEventListener('keydown', event => {
        if (!['ArrowUp', 'ArrowDown'].includes(event.key)) return;
        event.preventDefault();
        if (!step(event.key === 'ArrowUp')) return;
        const list = box.parentElement;
        save();
        list.querySelector(`[data-grip="${folder.id}"]`)?.focus();
    });
    return handle;
}

/** 한 줄짜리 폴더. 줄을 누르면 접히고 펼쳐진다. forceOpen은 검색 중일 때 쓴다. */
export function folderBox({ folder, count, folders, forceOpen = false, note = '' }) {
    const open = forceOpen || !folder.closed;
    const box = el('div', 'ap-folder'), head = el('div', 'ap-folder-head'), toggle = el('button', 'ap-folder-toggle'), body = el('div', 'ap-folder-body');
    const tool = (label, name, className, handler) => {
        const node = el('button', `ap-text-button ${className}`.trim());
        node.type = 'button';
        node.title = label;
        node.setAttribute('aria-label', `${folder.name}: ${label}`);
        node.append(icon(name));
        node.addEventListener('click', handler);
        return node;
    };
    toggle.type = 'button';
    toggle.dataset.folder = folder.id;
    toggle.setAttribute('aria-expanded', String(open));
    toggle.append(icon('fa-chevron-right'), icon(open ? 'fa-folder-open' : 'fa-folder'), el('strong', '', folder.name), el('span', 'ap-folder-count', note ? `${count} · ${note}` : String(count)));
    toggle.addEventListener('click', () => { if (!forceOpen) folders.toggle(folder.id); });
    const fill = tool('넣을 항목 고르기', 'fa-plus', 'ap-folder-fill', () => void folders.fill(folder.id));
    fill.append(el('span', '', '넣기'));
    head.append(toggle, ...(!forceOpen && folders.list().length > 1 ? [sortHandle(box, folder, folders)] : []), fill, tool('폴더 이름 변경', 'fa-pen', '', () => void folders.rename(folder.id)), tool('폴더 없애기', 'fa-trash-can', 'ap-danger', () => void folders.remove(folder.id)));
    body.hidden = !open;
    box.append(head, body);
    return { box, body };
}

/** 빈 폴더 안내와 고르기 버튼. */
export function emptyFolder(folder, folders, label) {
    const node = el('div', 'ap-empty'), button = el('button', 'ap-button', label);
    button.type = 'button';
    button.prepend(icon('fa-plus'));
    button.addEventListener('click', () => void folders.fill(folder.id));
    node.append(button);
    return node;
}

/** 작은 네모 그림. 그림이 없거나 열리지 않으면 아이콘을 보인다. */
// ST의 작은 미리보기가 꺼져 있으면 원본 사진이 그대로 온다. 보이는 것만 몇 장씩 받아 작게 줄여 쓴다.
const PICTURE_WIDTH = 160, SMALL_FILE = 60 * 1024, AT_ONCE = 4;
const pictures = new Map(), sources = new WeakMap(), waiting = new Set();
let running = 0;
const watcher = new IntersectionObserver(entries => {
    for (const { target, isIntersecting } of entries) if (isIntersecting) waiting.add(target); else waiting.delete(target);
    loadPictures();
}, { scrollMargin: '160px' });

async function smallPicture(url) {
    const response = await fetch(url);
    if (!response.ok) throw new Error(`HTTP ${response.status}`);
    const file = await response.blob();
    if (file.size <= SMALL_FILE) return URL.createObjectURL(file);
    const bitmap = await createImageBitmap(file, { resizeWidth: PICTURE_WIDTH, resizeQuality: 'medium' }), canvas = el('canvas');
    canvas.width = bitmap.width;
    canvas.height = bitmap.height;
    canvas.getContext('2d').drawImage(bitmap, 0, 0);
    bitmap.close();
    return URL.createObjectURL(await new Promise((resolve, reject) => canvas.toBlob(blob => blob ? resolve(blob) : reject(new Error('toBlob')), 'image/webp', .85)));
}

async function showPicture(picture) {
    const url = sources.get(picture);
    // 줄이지 못하면 원본을 그대로 보여 준다.
    if (!pictures.has(url)) pictures.set(url, smallPicture(url).catch(() => { pictures.delete(url); return url; }));
    picture.src = await pictures.get(url);
}

function loadPictures() {
    while (running < AT_ONCE && waiting.size) {
        const [picture] = waiting;
        waiting.delete(picture);
        watcher.unobserve(picture);
        running++;
        void showPicture(picture).finally(() => { running--; loadPictures(); });
    }
}

/** 프로필 사진은 같은 주소로 바뀔 수 있어, 창을 새로 열 때 줄여 둔 사진을 버린다. */
export function forgetPictures() {
    for (const saved of pictures.values()) void saved.then(url => { if (url.startsWith('blob:')) URL.revokeObjectURL(url); });
    pictures.clear();
}

export function thumbnail(image, fallbackIcon) {
    const thumb = el('span', 'ap-pick-thumb');
    thumb.append(icon(fallbackIcon));
    if (image) {
        const picture = el('img');
        picture.alt = '';
        picture.addEventListener('error', () => picture.remove(), { once: true });
        sources.set(picture, image);
        thumb.append(picture);
        watcher.observe(picture);
    }
    return thumb;
}

// 한 페이지는 두 줄, 세로는 화면 높이에 맞춰 2~5칸. OTHER_HEIGHT는 창에서 목록이 아닌 부분의 높이다.
const MAX_ROWS = 5, ROW_HEIGHT = 66, OTHER_HEIGHT = 280;

/** 항목을 페이지로 나눠 담고 옆으로 넘긴다. 손가락으로 미는 것은 브라우저의 가로 스크롤이 맡는다. */
function createPages(track, nodes, total, empty, flat = false) {
    const bar = el('div', 'ap-pick-pager'), label = el('span');
    let page = 0, size = 0, pages = [], settle = 0, wheeled = 0;
    const turn = (name, title, step) => {
        const node = el('button', 'ap-icon-button');
        node.type = 'button';
        node.title = title;
        node.setAttribute('aria-label', title);
        node.append(icon(name));
        node.addEventListener('click', () => go(page + step));
        return node;
    };
    const previous = turn('fa-chevron-left', '이전 페이지', -1), next = turn('fa-chevron-right', '다음 페이지', 1);
    const show = () => {
        label.textContent = `${page + 1} / ${Math.max(1, pages.length)}`;
        previous.disabled = page <= 0;
        next.disabled = page >= pages.length - 1;
    };
    function go(to, smooth = !matchMedia('(prefers-reduced-motion: reduce)').matches) {
        page = Math.max(0, Math.min(to, pages.length - 1));
        track.scrollTo({ left: pages.length ? pages[page].offsetLeft - pages[0].offsetLeft : 0, behavior: smooth ? 'smooth' : 'instant' });
        show();
    }
    function layout(first = 0) {
        const rows = Math.min(Math.ceil(total / 2), Math.max(2, Math.min(MAX_ROWS, Math.floor((innerHeight - OTHER_HEIGHT) / ROW_HEIGHT)))), items = nodes();
        size = rows * 2;
        pages = [];
        for (let i = 0; i < items.length; i += size) {
            const box = el('div', 'ap-pick-page');
            box.append(...items.slice(i, i + size));
            pages.push(box);
        }
        track.style.setProperty('--ap-pick-rows', rows);
        track.style.setProperty('--ap-pick-total', total);
        // 목록으로 볼 때는 페이지 없이 한 줄에 한 명씩 이어 놓고 위아래로 내린다.
        if (flat) pages = [];
        track.replaceChildren(...(flat && items.length ? items : pages.length ? pages : [empty]));
        bar.hidden = flat || total <= size;
        go(Math.floor(first / size), false);
    }
    track.addEventListener('scroll', () => {
        clearTimeout(settle);
        settle = setTimeout(() => { if (track.clientWidth) { page = Math.round(track.scrollLeft / track.clientWidth); show(); } }, 120);
    });
    track.addEventListener('wheel', event => {
        if (pages.length < 2 || event.ctrlKey || Math.abs(event.deltaY) <= Math.abs(event.deltaX)) return;
        event.preventDefault();
        if (event.timeStamp - wheeled < 250) return;
        wheeled = event.timeStamp;
        go(page + Math.sign(event.deltaY));
    }, { passive: false });
    const resized = () => { if (track.isConnected) { if (!flat) layout(page * size); } else removeEventListener('resize', resized); };
    addEventListener('resize', resized);
    bar.append(previous, label, next);
    return { bar, layout, setFlat(on) { flat = on; layout(); } };
}

/** 항목을 여러 개 고르는 화면. picked는 고른 원본 항목의 Set이다. note는 이름 아래 설명, disabled는 고를 수 없는 항목이다. list는 두 줄씩 페이지로 나눠 옆으로 넘기고, 버튼으로 사진 없는 한 줄 목록(flat)과 오간다. */
export function createFolderPicker({ rows, placeholder, fallbackIcon, list = false, flat = false, onFlat }) {
    const root = el('div', `ap-folder-picker${list ? ' is-list' : ''}`), tools = el('div', 'ap-gallery-tools'), grid = el('div', 'ap-pick-grid'), count = el('p', 'ap-help');
    const picked = new Set(rows.filter(row => row.inside).map(row => row.item));
    const search = el('input', 'ap-input'), all = el('button', 'ap-button'), none = el('p', 'ap-empty', '찾는 항목이 없습니다.');
    search.type = 'search';
    search.placeholder = placeholder;
    search.setAttribute('aria-label', placeholder);
    all.type = 'button';
    count.setAttribute('role', 'status');
    const cells = rows.map(({ item, name, image, from, note = from && `지금: ${from}`, disabled = false }) => {
        const node = el('label', 'ap-pick-item'), copy = el('span'), input = el('input', 'ap-check');
        input.type = 'checkbox';
        input.addEventListener('change', () => { if (input.checked) picked.add(item); else picked.delete(item); sync(); });
        input.disabled = disabled;
        copy.append(el('strong', '', name));
        if (note) copy.append(el('small', '', note));
        node.append(thumbnail(image, fallbackIcon), copy, input);
        return { item, node, input, name, key: name.toLocaleLowerCase() };
    });
    const shown = () => cells.filter(cell => !cell.node.hidden);
    function sync() {
        for (const cell of cells) cell.input.checked = picked.has(cell.item);
        const visible = shown(), usable = visible.filter(cell => !cell.input.disabled), full = usable.length > 0 && usable.every(cell => picked.has(cell.item));
        all.replaceChildren(icon('fa-check-double'), document.createTextNode(full ? '전체 해제' : '전체'));
        all.disabled = !usable.length;
        none.hidden = visible.length > 0;
        const names = cells.filter(cell => picked.has(cell.item)).map(cell => cell.name);
        count.textContent = !list ? `${names.length}개 선택` : names.length ? `${names.length}명 선택 · ${names.join(', ')}` : '아직 고르지 않았습니다.';
    }
    all.addEventListener('click', () => {
        const visible = shown().filter(cell => !cell.input.disabled), full = visible.every(cell => picked.has(cell.item));
        for (const cell of visible) if (full) picked.delete(cell.item); else picked.add(cell.item);
        sync();
    });
    search.addEventListener('input', () => {
        const query = search.value.trim().toLocaleLowerCase();
        for (const cell of cells) cell.node.hidden = !cell.key.includes(query);
        if (pages) pages.layout();
        sync();
    });
    const view = el('button', 'ap-button');
    view.type = 'button';
    const showView = () => {
        root.classList.toggle('is-flat', flat);
        view.replaceChildren(icon(flat ? 'fa-image' : 'fa-list'), document.createTextNode(flat ? '사진' : '목록'));
        view.title = flat ? '사진으로 보기' : '한 줄 목록으로 보기';
    };
    view.addEventListener('click', () => { flat = !flat; showView(); pages.setFlat(flat); onFlat?.(flat); });
    tools.append(search, list ? view : all);
    if (list) showView();
    const pages = list && createPages(grid, () => shown().map(cell => cell.node), cells.length, none, flat);
    if (pages) {
        const foot = el('div', 'ap-pick-foot');
        foot.append(count, pages.bar);
        root.append(tools, grid, foot);
        pages.layout();
    } else {
        grid.append(...cells.map(cell => cell.node), none);
        root.append(tools, grid, count);
    }
    sync();
    return { root, picked };
}
