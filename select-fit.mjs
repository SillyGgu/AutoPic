/**
 * 펼친 목록은 브라우저가 그리며 폭을 가장 긴 항목에 맞춘다. 이름이 길면 창과 화면 밖으로 나가므로
 * 열기 직전에 들어갈 만큼만 보이게 줄인다. 값과 원래 글자는 그대로 두고 label만 쓴다.
 * 휴대폰은 목록을 따로 띄우고 긴 이름을 줄바꿈하므로 줄이지 않는다.
 */
const MIN_WIDTH = 260, SCROLLBAR = 22;
const context = document.createElement('canvas').getContext('2d');

function shorten(text, room, spacing, tail = 0) {
    const width = value => context.measureText(value).width + value.length * spacing;
    if (width(text) <= room) return text;
    const chars = Array.from(text), end = tail ? chars.slice(-tail).join('') : '';
    let low = 1, high = chars.length;
    while (low < high) {
        const middle = Math.ceil((low + high) / 2);
        if (width(`${chars.slice(0, middle).join('')}…${end}`) <= room) low = middle;
        else high = middle - 1;
    }
    return `${chars.slice(0, low).join('').trimEnd()}…${end}`;
}

export function fitSelect(select) {
    restoreSelect(select);
    const box = select.getBoundingClientRect(), style = getComputedStyle(select);
    const holder = (select.closest('dialog, .ap-root') || document.body).getBoundingClientRect();
    const edge = Math.min(holder.right, document.documentElement.clientWidth) - 8;
    const popup = Math.max(box.width, Math.min(MIN_WIDTH, edge - box.left));
    // 지금 고른 항목을 굵게 그리는 브라우저가 있어 굵은 글자로 잰다.
    context.font = `700 ${style.fontSize} ${style.fontFamily}`;
    const spacing = Math.max(0, parseFloat(style.letterSpacing) || 0);
    const room = popup - parseFloat(style.paddingLeft) - parseFloat(style.paddingRight) - SCROLLBAR;
    const seen = new Set();
    for (const node of select.querySelectorAll('option')) {
        const text = node.text, space = room - (node.parentElement === select ? 0 : 20);
        let label = shorten(text, space, spacing);
        // 앞부분이 같은 긴 이름끼리는 끝부분도 보여 구별되게 한다.
        if (label !== text && seen.has(label)) label = shorten(text, space, spacing, 6);
        seen.add(label);
        if (label !== text) { node.label = label; node.dataset.apFit = ''; }
    }
    for (const node of select.querySelectorAll('optgroup')) {
        const label = shorten(node.label, room, spacing);
        if (label !== node.label) { node.dataset.apFit = node.label; node.label = label; }
    }
}

function restoreSelect(select) {
    for (const node of select.querySelectorAll('[data-ap-fit]')) {
        if (node.tagName === 'OPTGROUP') node.label = node.dataset.apFit;
        else node.removeAttribute('label');
        delete node.dataset.apFit;
    }
}

export function watchSelects() {
    const find = event => event.target instanceof Element && event.target.closest('.ap-root select');
    const fit = event => {
        const select = find(event);
        if (select && !matchMedia('(pointer: coarse)').matches) fitSelect(select);
    };
    document.addEventListener('pointerdown', fit, true);
    document.addEventListener('focusin', fit);
    document.addEventListener('focusout', event => { const select = find(event); if (select) restoreSelect(select); });
}
