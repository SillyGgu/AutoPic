import { createAutopicId } from './id.mjs';

// 그림체 프리셋의 저장·선택·비교 로직. DOM은 다루지 않는다(style-ui.mjs 담당).
// Only small, explicitly selected values belong in a style preset. Never store image data.
const FIELDS = ['width', 'height', 'steps', 'scale', 'sampler', 'scheduler', 'quality', 'ucPreset', 'uc_preset', 'prefix', 'negative_prompt', 'dataset', 'transparent', 'variety', 'normalizeVibes', 'effort'];
export const MAX_STYLES = 32;
const MAX_COVER_LENGTH = 600;

export function styleSnapshot(nai, settings) {
    const values = {};
    for (const key of FIELDS) {
        const value = settings[key];
        if (['string', 'boolean', 'number'].includes(typeof value) && (typeof value !== 'number' || Number.isFinite(value))) values[key] = value;
    }
    const snapshot = { settings: values, cfg_rescale: Number(nai.cfg_rescale) || 0 };
    if (JSON.stringify(snapshot).length > 16000) throw new Error('그림체 프롬프트가 너무 깁니다. 그림체는 16,000자 이내로 저장해 주세요.');
    return snapshot;
}

export function stylesFor(nai) {
    return (nai.stylePresets || []).filter(p => p.model === nai.generationMode);
}

export function storeStyle(nai, name, snapshot, updateId) {
    name = String(name ?? '').trim();
    if (!name || name.length > 48) throw new Error('이름을 1~48자로 입력해 주세요.');
    const items = nai.stylePresets || [];
    const current = items.find(p => p.id === updateId && p.model === nai.generationMode);
    if (updateId && !current) throw new Error('바꿀 그림체를 먼저 선택해 주세요.');
    const others = items.filter(p => p !== current && p.model === nai.generationMode);
    if (others.some(p => p.name.toLocaleLowerCase() === name.toLocaleLowerCase())) throw new Error('같은 이름의 그림체가 있습니다. 다른 이름을 입력해 주세요.');
    const twin = others.find(p => JSON.stringify(p.snapshot) === JSON.stringify(snapshot));
    if (twin) throw new Error(`‘${twin.name}’과(와) 설정이 똑같습니다.`);
    if (!current && items.length >= MAX_STYLES) throw new Error(`그림체는 두 모델을 합쳐 최대 ${MAX_STYLES}개입니다. 쓰지 않는 그림체를 삭제해 주세요.`);
    const entry = { ...current, id: current?.id || createAutopicId(), model: nai.generationMode, name, snapshot };
    const next = current ? items.map(p => p === current ? entry : p) : [...items, entry];
    if (JSON.stringify(next).length > 160000) throw new Error('그림체 저장 한도에 도달했습니다. 긴 프롬프트나 쓰지 않는 그림체를 줄여 주세요.');
    nai.stylePresets = next;
    return entry.id;
}

/** True when the live settings no longer equal what the style stored. */
export function isStyleModified(nai, style) {
    const live = nai.directSettings?.[nai.generationMode] || {};
    if ((Number(nai.cfg_rescale) || 0) !== (Number(style.snapshot?.cfg_rescale) || 0)) return true;
    // 저장된 적 없는 항목은 모델 기본값을 쓰므로 바뀐 것으로 보지 않는다.
    return Object.entries(style.snapshot?.settings || {}).some(([key, value]) => Object.hasOwn(live, key) && live[key] !== value);
}

function matchesLiveSettings(nai, style) {
    const live = nai.directSettings?.[nai.generationMode] || {};
    return !isStyleModified(nai, style) && ['prefix', 'negative_prompt'].every(key => (live[key] || '') === (style.snapshot?.settings?.[key] || ''));
}

export function setActiveStyle(nai, id) {
    nai.activeStyles = { ...nai.activeStyles, [nai.generationMode]: id || '' };
}

/** 선택한 그림체. 예전 버전에서 올라온 경우 현재 설정과 똑같은 그림체를 한 번 찾아 준다. */
export function activeStyle(nai) {
    const styles = stylesFor(nai);
    const saved = nai.activeStyles?.[nai.generationMode];
    if (saved !== undefined) return styles.find(p => p.id === saved) || null;
    const matches = styles.filter(p => matchesLiveSettings(nai, p));
    if (matches.length !== 1) return null;
    setActiveStyle(nai, matches[0].id);
    return matches[0];
}

export function applyStyle(nai, style) {
    nai.directSettings = {
        ...nai.directSettings,
        [nai.generationMode]: { ...nai.directSettings?.[nai.generationMode], ...style.snapshot.settings },
    };
    nai.cfg_rescale = style.snapshot.cfg_rescale;
    setActiveStyle(nai, style.id);
}

/** 저장된 설정은 그대로 두고 이번 요청에만 다른 그림체를 쓰는 복사본을 만든다. */
export function withStyle(nai, id) {
    const style = stylesFor(nai).find(p => p.id === id);
    if (!style) return nai;
    const copy = { ...nai };
    applyStyle(copy, style);
    return copy;
}

/** 그림 파일이 아니라 ST에 저장된 그림의 주소만 기억한다. */
export function setStyleCover(nai, id, src) {
    const value = String(src || '');
    if (value && (value.startsWith('data:') || value.length > MAX_COVER_LENGTH)) throw new Error('ST에 저장된 그림만 표지로 쓸 수 있습니다.');
    nai.stylePresets = (nai.stylePresets || []).map(p => {
        if (p.id !== id) return p;
        const { cover, ...rest } = p;
        return value ? { ...rest, cover: value } : rest;
    });
}

/** 표지를 따로 정하지 않은 그림체는 처음 그린 그림을 계속 표지로 쓴다. */
export function rememberStyleImage(nai, id, src) {
    const style = stylesFor(nai).find(p => p.id === id);
    if (style && !style.lastImage && src.length <= MAX_COVER_LENGTH && !src.startsWith('data:')) style.lastImage = src;
}

/**
 * Two sources share one view: AutoPic's own presets (direct mode) and the styles of
 * ST's Image Generation extension (legacy mode).
 */
export function createStyleController({ getNai, isDirect, getSettings, getSd, getFolders, selectSdStyle, drafts, save, refresh, askConfirm, askName }) {
    let undoState = null;

    function view() {
        const nai = getNai();
        if (!isDirect(nai)) {
            const sd = getSd() || {};
            const styles = (Array.isArray(sd.styles) ? sd.styles : []).map(s => ({ id: s.name, name: s.name }));
            const active = (sd.styles || []).find?.(s => s.name === sd.style) || null;
            return {
                direct: false, folders: [], styles, active: active && { id: active.name, name: active.name },
                modified: !!active && ((active.prefix || '') !== (sd.prompt_prefix || '') || (active.negative || '') !== (sd.negative_prompt || '')),
            };
        }
        const active = activeStyle(nai);
        return {
            direct: true, folders: getFolders(),
            styles: stylesFor(nai).map(({ id, name, folder, cover, lastImage, usedAt, snapshot }) => ({
                id, name, folder, cover, lastImage, usedAt, width: snapshot.settings.width, height: snapshot.settings.height,
                steps: snapshot.settings.steps, summary: String(snapshot.settings.prefix || '').slice(0, 240),
            })),
            active: active && { id: active.id, name: active.name },
            modified: !!active && (isStyleModified(nai, active) || drafts.has(nai.generationMode)),
            canUndo: undoState?.model === nai.generationMode ? undoState.name : '',
        };
    }

    function current() {
        const style = activeStyle(getNai());
        if (!style) throw new Error('그림체를 먼저 선택해 주세요.');
        return style;
    }

    function capture() {
        const nai = getNai(), model = nai.generationMode;
        return {
            model, name: activeStyle(nai)?.name || '직접 설정한 값', activeId: nai.activeStyles?.[model] || '',
            settings: structuredClone(nai.directSettings?.[model] || {}), cfg: nai.cfg_rescale, drafts: drafts.copy(model),
        };
    }

    /** 저장하지 못하면 입력 중이던 프롬프트를 적용하지 않은 상태로 되돌린다. */
    function storeWithDrafts(store) {
        const nai = getNai(), model = nai.generationMode, before = nai.directSettings, typed = drafts.copy(model);
        drafts.commit(model);
        try {
            const settings = getSettings();
            if (!settings) throw new Error('모델 설정을 아직 불러오지 못했습니다. 서버 플러그인 연결을 확인해 주세요.');
            store(nai, styleSnapshot(nai, settings));
        } catch (error) {
            nai.directSettings = before;
            drafts.restore(model, typed);
            throw error;
        }
        undoState = null;
        save(); refresh();
    }

    function pick(id) {
        const nai = getNai();
        if (!isDirect(nai)) { selectSdStyle(id); return; }
        const style = stylesFor(nai).find(p => p.id === id);
        if (!style) return;
        const previous = capture();
        style.usedAt = Date.now();
        applyStyle(nai, style);
        undoState = previous;
        save();
        refresh({ replacePrompts: ['prefix', 'negative_prompt'] });
    }

    return {
        view,
        pick,
        undo() {
            const nai = getNai();
            if (!undoState || undoState.model !== nai.generationMode) return;
            const state = undoState;
            undoState = null;
            nai.directSettings = { ...nai.directSettings, [state.model]: state.settings };
            nai.cfg_rescale = state.cfg;
            setActiveStyle(nai, state.activeId);
            drafts.restore(state.model, state.drafts);
            save();
            refresh();
        },
        /** 선택만 해제한다. 현재 설정값은 바꾸지 않는다. */
        clear() { setActiveStyle(getNai(), ''); undoState = null; save(); },
        create(name) {
            // 입력 중이던 프롬프트가 빠진 채 저장되지 않도록 먼저 반영한다.
            storeWithDrafts((nai, snapshot) => setActiveStyle(nai, storeStyle(nai, name, snapshot)));
        },
        update() {
            const style = current();
            storeWithDrafts((nai, snapshot) => storeStyle(nai, style.name, snapshot, style.id));
        },
        revert() { pick(current().id); },
        async rename() {
            const style = current();
            const name = await askName(style.name);
            if (typeof name !== 'string' || !name.trim() || name.trim() === style.name) return;
            storeStyle(getNai(), name, style.snapshot, style.id);
            save();
        },
        async remove() {
            const style = current();
            if (!await askConfirm(style.name)) return;
            const nai = getNai();
            nai.stylePresets = (nai.stylePresets || []).filter(p => p.id !== style.id);
            if (!nai.stylePresets.length) delete nai.stylePresets;
            setActiveStyle(nai, '');
            undoState = null;
            save();
        },
        setCover(src, id) {
            const style = id ? stylesFor(getNai()).find(p => p.id === id) : current();
            if (!style) throw new Error('그림체를 찾지 못했습니다.');
            setStyleCover(getNai(), style.id, src);
            save();
            return style.name;
        },
    };
}
