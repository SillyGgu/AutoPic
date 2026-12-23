import { MAX_MANUAL_IMAGES } from './manual-generation.mjs';
import { getManualPresetEntries } from './manual-prompt.mjs';

export function bindManualPresetSelection(root, { getManualParams, getContext, save }) {
    if (!root) return;
    const enabled = root.querySelector('#autopic_manual_preset_enabled');
    const fields = root.querySelector('#autopic_manual_preset_fields');
    const preset = root.querySelector('#autopic_manual_preset_name');
    const item = root.querySelector('#autopic_manual_preset_item');

    function store(changes) {
        const manual = getManualParams();
        manual.presetPrompt = { ...manual.presetPrompt, ...changes };
        save();
    }

    function refreshItems() {
        const entries = getManualPresetEntries(getContext(), preset.value);
        const selectedId = getManualParams().presetPrompt?.itemId;
        item.replaceChildren(new Option(entries.length ? '지시문을 선택하세요' : '선택할 지시문이 없습니다', ''));
        for (const prompt of entries) item.add(new Option(prompt.name || prompt.identifier, prompt.identifier));
        item.value = entries.some(prompt => prompt.identifier === selectedId) ? selectedId : '';
        item.disabled = !entries.length;
    }

    function refreshPresets() {
        const selected = getManualParams().presetPrompt?.presetName ?? '';
        const names = getContext().getPresetManager?.('openai')?.getAllPresets?.() ?? [];
        preset.replaceChildren(new Option('현재 Chat Completion 프리셋', ''), ...names.map(name => new Option(name, name)));
        if (selected && !names.includes(selected)) preset.add(new Option(`${selected} (사용할 수 없음)`, selected));
        preset.value = selected;
        refreshItems();
    }

    const stored = getManualParams().presetPrompt;
    enabled.checked = !!stored?.enabled;
    fields.hidden = !enabled.checked;
    if (enabled.checked) refreshPresets();

    enabled.addEventListener('change', () => {
        store({ enabled: enabled.checked });
        fields.hidden = !enabled.checked;
        if (enabled.checked) refreshPresets();
    });
    preset.addEventListener('focus', refreshPresets);
    preset.addEventListener('change', () => {
        store({ presetName: preset.value, itemId: '' });
        refreshItems();
    });
    item.addEventListener('change', () => store({ itemId: item.value }));
    const roleDefaults = { instruction: 'system', preset: 'system', task: 'user' };
    for (const [part, defaultRole] of Object.entries(roleDefaults)) {
        const control = root.querySelector(`[data-manual-role="${part}"]`);
        const manual = getManualParams();
        const legacyRole = part === 'preset' ? stored?.role : undefined;
        control.value = manual.promptRoles?.[part] ?? legacyRole ?? defaultRole;
        if (!control.value) control.value = defaultRole;
        control.addEventListener('change', () => {
            const current = getManualParams();
            current.promptRoles = { ...current.promptRoles, [part]: control.value };
            save();
        });
    }
}

export async function showManualGenerationOptions({ theme = 'dark', styleText = '', existing, lastOptions, popup, popupType, warn }) {
    const root = document.createElement('div');
    root.className = `ap-root ap-dialog theme-${theme}`;
    root.innerHTML = `<div class="ap-dialog-title" role="heading" aria-level="3">이 메시지 그리기</div>
        <p class="ap-help ap-first" data-manual-style></p>
        <label class="ap-field">그리고 싶은 장면<textarea class="ap-input" data-manual="request" rows="3" placeholder="비워 두면 AI가 대화에서 장면을 고릅니다"></textarea></label>
        <div class="ap-field-grid">
            <label class="ap-field">그림 수<input class="ap-input" data-manual="count" type="number" min="1" max="${MAX_MANUAL_IMAGES}" step="1" value="1"><small>1–${MAX_MANUAL_IMAGES}장, 모두 다른 장면</small></label>
            <label class="ap-field">넣을 위치<select class="ap-input" data-manual="placement"><option value="bottom">메시지 맨 아래</option><option value="free">AI가 문단 사이에 배치</option></select></label>
        </div>
        <label class="ap-field">참고할 대화<select class="ap-input" data-manual="previous"><option value="0">이 메시지만</option><option value="1">직전 메시지까지</option><option value="2">이전 2개까지</option><option value="4">이전 4개까지</option><option value="8">이전 8개까지</option></select></label>
        ${existing ? `<label class="ap-field">이미 있는 그림<select class="ap-input" data-manual="mode"><option value="append">그대로 두고 추가</option><option value="replace">지우고 새로 만들기</option></select><small>그림 파일 자체는 지우지 않습니다.</small></label>` : ''}`;
    root.querySelector('[data-manual-style]').textContent = `그림체: ${styleText}`;
    if (lastOptions) {
        const count = Number(lastOptions.count);
        if (Number.isInteger(count) && count >= 1 && count <= MAX_MANUAL_IMAGES) {
            root.querySelector('[data-manual="count"]').value = String(count);
        }
        if (typeof lastOptions.request === 'string') root.querySelector('[data-manual="request"]').value = lastOptions.request;
        for (const key of ['placement', 'previous', 'mode']) {
            const select = root.querySelector(`[data-manual="${key}"]`);
            const value = String(lastOptions[key] ?? '');
            if (select && Array.from(select.options).some(option => option.value === value)) select.value = value;
        }
    }
    let options;
    const result = await popup(root, popupType, '', {
        okButton: '그리기', cancelButton: '취소', wide: true, allowVerticalScrolling: true,
        onClosing: dialog => {
            if (dialog.result !== 1) return true;
            const read = key => root.querySelector(`[data-manual="${key}"]`)?.value || '';
            const count = Number(read('count'));
            if (!Number.isInteger(count) || count < 1 || count > MAX_MANUAL_IMAGES) { warn(`그림 수는 1~${MAX_MANUAL_IMAGES} 사이의 정수로 입력해 주세요.`); return false; }
            options = {request: read('request').trim(), count, placement: read('placement'), previous: Number(read('previous')), mode: existing ? read('mode') : 'append'};
            return true;
        },
    });
    return result ? options : null;
}

