import { createAutopicId } from './id.mjs';
import { el, icon } from './style-ui.mjs';

// Precise Reference: 모델마다 받을 수 있는 것이 다르다. V4.5는 Fidelity, V5는 의상 참조와 강도 5까지.
const MODES = [['character&style', '캐릭터와 그림체'], ['character', '캐릭터만'], ['style', '그림체만'], ['costume', '의상만']];
const LETTERBOX_SIZES = [[1024, 1536], [1536, 1024], [1472, 1472]];
const MAX_STORED_SIDE = 1536;
const clamp = (value, min, max) => Math.min(max, Math.max(min, Number.isFinite(value) ? value : 1));

/** 서버 플러그인이 알려 준 지원 범위. 예전 플러그인은 V4.5에서 한 장만 받는다. */
export function referenceSupport(profile) {
    if (profile?.references) return profile.references;
    return profile?.reference ? { max: 1, strengthMax: 1, fidelity: true, outfit: false, bucket: false } : null;
}

/** 예전 한 장짜리 설정을 목록으로 옮긴다. 그림 자체는 복사하지 않고 원래 자리를 가리킨다. */
export function migrateReferences(nai) {
    if (Array.isArray(nai.refImages)) return;
    nai.refImages = nai.refImage
        ? [{ id: createAutopicId(), legacy: true, mode: nai.refMode || 'character&style', strength: nai.refStrength ?? 1, fidelity: nai.refFidelity ?? 1 }]
        : [];
}

export function referenceUrl(nai, ref) {
    if (ref.legacy) return nai.refImage ? `data:image/png;base64,${nai.refImage}` : '';
    return ref.src || '';
}

export function prefersSameOutfit(ref) {
    return ref.sameOutfit ?? ref.mode === 'character&style';
}

/** 이 모델에 실제로 보낼 참조와, 보내지 않는 이유. */
export function planReferences(nai, support) {
    let used = 0;
    return (nai.refImages || []).map(ref => {
        let skip = '';
        if (ref.enabled === false) skip = '꺼짐';
        else if (!referenceUrl(nai, ref)) skip = '그림 없음';
        else if (!support) skip = '이 모델은 참조를 쓸 수 없음';
        else if (ref.mode === 'costume' && !support.outfit) skip = '의상 참조는 V5 전용';
        else if (used >= support.max) skip = `한 번에 ${support.max}장까지`;
        else used++;
        return { ref, skip };
    });
}

export function activeReferences(nai, support) {
    return nai.refEnabled ? planReferences(nai, support).filter(item => !item.skip).map(item => item.ref) : [];
}

function loadImage(url) {
    return new Promise((resolve, reject) => {
        const image = new Image();
        image.onload = () => resolve(image);
        image.onerror = () => reject(new Error('참조 이미지를 열지 못했습니다. 지우고 다시 추가해 주세요.'));
        image.src = url;
    });
}

function draw(image, width, height, box) {
    const canvas = document.createElement('canvas');
    canvas.width = width;
    canvas.height = height;
    const context = canvas.getContext('2d');
    context.imageSmoothingQuality = 'high';
    context.fillStyle = '#000';
    context.fillRect(0, 0, width, height);
    context.drawImage(image, box.x, box.y, box.width, box.height);
    return canvas.toDataURL('image/png').split(',')[1];
}

/** V4.5: 허용된 세 크기 중 비율이 가까운 판에 검은 여백을 두고 넣는다. */
export async function letterboxReference(url) {
    const image = await loadImage(url), aspect = image.width / image.height;
    const [width, height] = LETTERBOX_SIZES.reduce((best, size) => Math.abs(size[0] / size[1] - aspect) < Math.abs(best[0] / best[1] - aspect) ? size : best);
    const scale = Math.min(width / image.width, height / image.height);
    const w = Math.max(1, Math.round(image.width * scale)), h = Math.max(1, Math.round(image.height * scale));
    return draw(image, width, height, { x: Math.floor((width - w) / 2), y: Math.floor((height - h) / 2), width: w, height: h });
}

const tall = Array.from({ length: 49 }, (_, i) => 4096 - i * 64).map(h => [Math.floor(1048576 / h / 64) * 64, h]);
const BUCKETS = [...tall, ...tall.slice(0, -1).map(([w, h]) => [h, w])];

/** V5: 비율이 가장 가까운 약 1메가픽셀 크기로 채우고 넘치는 가장자리를 자른다. */
export function referenceBucket(width, height) {
    const shape = Math.log(width / height);
    const distance = ([w, h]) => Math.abs(shape - Math.log(w / h));
    return BUCKETS.reduce((best, size) => distance(size) < distance(best) ? size : best);
}
async function cropReference(url) {
    const image = await loadImage(url), [width, height] = referenceBucket(image.width, image.height);
    const scale = Math.max(width / image.width, height / image.height), w = image.width * scale, h = image.height * scale;
    return draw(image, width, height, { x: (width - w) / 2, y: (height - h) / 2, width: w, height: h });
}

const prepared = new Map();
function prepare(url, bucket) {
    const key = `${bucket}:${url}`;
    if (!prepared.has(key)) {
        if (prepared.size >= 16) prepared.delete(prepared.keys().next().value);
        const job = bucket ? cropReference(url) : letterboxReference(url);
        prepared.set(key, job);
        job.catch(() => prepared.delete(key));
    }
    return prepared.get(key);
}

/** 서버 플러그인에 보낼 값. */
export async function buildReferences(nai, support) {
    return Promise.all(activeReferences(nai, support).map(async ref => ({
        image: await prepare(referenceUrl(nai, ref), support.bucket),
        mode: ref.mode,
        strength: clamp(ref.strength, 0, support.strengthMax),
        ...(support.fidelity ? { fidelity: clamp(ref.fidelity, 0, 1) } : {}),
        ...(support.outfit ? { sameOutfit: prefersSameOutfit(ref) } : {}),
    })));
}

/** 고른 파일은 ST의 그림 폴더에 저장하고 설정에는 주소만 남긴다. */
export async function addReferenceFile(nai, file, saveImage) {
    const url = URL.createObjectURL(file);
    try {
        const image = await loadImage(url).catch(() => { throw new Error('이 그림 파일은 열 수 없습니다. PNG, JPG, WebP로 다시 시도해 주세요.'); });
        const scale = Math.min(1, MAX_STORED_SIDE / Math.max(image.width, image.height));
        const width = Math.max(1, Math.round(image.width * scale)), height = Math.max(1, Math.round(image.height * scale));
        const src = await saveImage(draw(image, width, height, { x: 0, y: 0, width, height }), 'AutoPic', `reference_${createAutopicId()}`, 'png');
        nai.refImages = [...(nai.refImages || []), { id: createAutopicId(), src, mode: 'character&style', strength: 1, fidelity: 1 }];
    } finally { URL.revokeObjectURL(url); }
}

function slider(label, value, max, onInput) {
    const box = el('div'), head = el('div', 'ap-title-row'), output = el('output', 'ap-value', value.toFixed(2)), input = el('input', 'ap-range');
    Object.assign(input, { type: 'range', min: '0', max: String(max), step: '0.05', value: String(value) });
    input.setAttribute('aria-label', label);
    input.addEventListener('input', () => { output.textContent = Number(input.value).toFixed(2); onInput(Number(input.value)); });
    head.append(el('span', '', label), output);
    box.append(head, input);
    return box;
}

function toggle(label, checked, onChange) {
    const row = el('label', 'ap-switch-row'), copy = el('span'), input = el('input', 'ap-toggle'), mark = el('span', 'ap-switch');
    copy.append(el('strong', '', label));
    input.type = 'checkbox';
    input.setAttribute('role', 'switch');
    input.checked = checked;
    mark.setAttribute('aria-hidden', 'true');
    input.addEventListener('change', () => onChange(input.checked));
    row.append(copy, input, mark);
    return row;
}

export function renderReferences(root, nai, support, save) {
    if (!root) return;
    const signature = JSON.stringify([nai.refImages, support]);
    if (root.dataset.signature === signature) return;
    const store = (ref, changes, redraw = false) => {
        // 저장 전의 최신 목록에서 같은 항목을 찾아 바꾼다.
        nai.refImages = nai.refImages.map(item => item.id === ref.id ? Object.assign(item, changes) : item);
        root.dataset.signature = JSON.stringify([nai.refImages, support]);
        if (redraw) { root.dataset.signature = ''; renderReferences(root, nai, support, save); }
        save();
    };
    root.dataset.signature = signature;
    root.replaceChildren(...planReferences(nai, support).map(({ ref, skip }, index) => {
        const item = el('div', 'ap-ref-item'), image = el('img'), body = el('div', 'ap-ref-body'), head = el('div', 'ap-ref-head');
        image.alt = `참조 이미지 ${index + 1}`;
        image.loading = 'lazy';
        image.src = referenceUrl(nai, ref);
        const mode = el('select', 'ap-input');
        mode.setAttribute('aria-label', `참조 이미지 ${index + 1}에서 가져올 것`);
        for (const [value, label] of MODES) if (value !== 'costume' || support?.outfit || ref.mode === value) mode.add(new Option(label, value));
        mode.value = ref.mode;
        mode.addEventListener('change', () => store(ref, { mode: mode.value, sameOutfit: undefined }, true));
        const remove = el('button', 'ap-icon-button ap-danger');
        remove.type = 'button';
        remove.title = '참조 이미지 빼기';
        remove.setAttribute('aria-label', `참조 이미지 ${index + 1} 빼기`);
        remove.append(icon('fa-trash-can'));
        remove.addEventListener('click', () => {
            if (ref.legacy) nai.refImage = '';
            nai.refImages = nai.refImages.filter(entry => entry.id !== ref.id);
            renderReferences(root, nai, support, save);
            save();
        });
        head.append(mode, remove);
        body.append(head, slider('Strength', clamp(ref.strength, 0, support?.strengthMax ?? 1), support?.strengthMax ?? 1, strength => store(ref, { strength })));
        if (support?.fidelity) body.append(slider('Fidelity', clamp(ref.fidelity, 0, 1), 1, fidelity => store(ref, { fidelity })));
        if (support?.outfit && ref.mode.startsWith('character')) body.append(toggle('같은 옷 유지', prefersSameOutfit(ref), sameOutfit => store(ref, { sameOutfit })));
        body.append(toggle('이 그림 사용', ref.enabled !== false, enabled => store(ref, { enabled }, true)));
        if (skip && ref.enabled !== false) body.append(el('p', 'ap-help is-error', `이번에는 쓰지 않습니다: ${skip}`));
        item.classList.toggle('is-off', ref.enabled === false);
        item.append(image, body);
        return item;
    }));
    if (!nai.refImages?.length) root.append(el('p', 'ap-empty', '추가한 참조 이미지가 없습니다.'));
}
