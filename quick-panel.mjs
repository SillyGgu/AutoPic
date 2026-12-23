import { el, icon, renderStylePicker, styleStateText } from './style-ui.mjs';

const SIZES = [['portrait', '세로', 'fa-image-portrait'], ['square', '정사각형', 'fa-square'], ['landscape', '가로', 'fa-image']];
const GAP = 8, MIN_HEIGHT = 260, MAX_HEIGHT = 640;

/**
 * 채팅 입력창 옆 버튼과 그 버튼으로 여는 패널.
 * getState()가 화면에 필요한 값을 모두 돌려주고, actions가 실제 동작을 맡는다.
 */
export function createQuickPanel({ getState, actions }) {
    let button, panel, parts, timer;

    function build() {
        panel = el('section', 'ap-root ap-quick');
        panel.id = 'autopic_quick_panel';
        panel.hidden = true;
        // 스타일 파일이 늦게 와도 화면 밖에 펼쳐지지 않게 한다.
        Object.assign(panel.style, { position: 'fixed', zIndex: '3001', boxSizing: 'border-box', overflow: 'hidden' });
        panel.tabIndex = -1;
        panel.setAttribute('role', 'dialog');
        panel.setAttribute('aria-label', '오토픽 빠른 패널');
        panel.innerHTML = `
            <header class="ap-quick-head">
                <strong>오토픽</strong>
                <button type="button" class="ap-icon-button" data-act="settings" title="전체 설정 열기" aria-label="전체 설정 열기"><i class="fa-solid fa-gear" aria-hidden="true"></i></button>
                <button type="button" class="ap-icon-button" data-act="close" title="닫기" aria-label="닫기"><i class="fa-solid fa-xmark" aria-hidden="true"></i></button>
            </header>
            <div class="ap-quick-body">
                <p class="ap-activity" data-part="activity" role="status" hidden></p>
                <label class="ap-switch-row"><span><strong>답변마다 자동으로 그리기</strong><small data-part="mode"></small></span><input type="checkbox" class="ap-toggle" role="switch" data-part="enabled"><span class="ap-switch" aria-hidden="true"></span></label>
                <div data-part="picker"></div>
                <div class="ap-undo" data-part="undo" hidden><span></span><button type="button" class="ap-link-button" data-act="undo">되돌리기</button></div>
                <div class="ap-quick-direct" data-part="direct">
                    <div class="ap-segment" role="group" aria-label="그림 크기" data-part="sizes"></div>
                    <label class="ap-switch-row"><span><strong>Seed 고정</strong><small data-part="seedText"></small></span><input type="checkbox" class="ap-toggle" role="switch" data-part="seed"><span class="ap-switch" aria-hidden="true"></span></label>
                </div>
                <label class="ap-field" data-part="profileBox" hidden>수동 생성 연결 프로필<select class="ap-input" data-part="profile"></select></label>
                <div class="ap-button-row">
                    <button type="button" class="ap-button ap-primary" data-act="draw"><i class="fa-solid fa-image" aria-hidden="true"></i>마지막 답변 생성</button>
                    <button type="button" class="ap-button" data-act="reroll"><i class="fa-solid fa-rotate" aria-hidden="true"></i>다시 뽑기</button>
                </div>
                <div data-part="recentBox" hidden><div class="ap-mini-title">최근 그림</div><div class="ap-recent" data-part="recent"></div></div>
            </div>`;
        parts = Object.fromEntries([...panel.querySelectorAll('[data-part]')].map(node => [node.dataset.part, node]));
        parts.sizes.append(...SIZES.map(([id, label, name]) => {
            const node = el('button', '', undefined);
            node.type = 'button';
            node.dataset.size = id;
            node.append(icon(name), document.createTextNode(label));
            return node;
        }));
        panel.addEventListener('click', event => {
            const size = event.target.closest('[data-size]');
            if (size) { actions.setSize(size.dataset.size); return; }
            const act = event.target.closest('[data-act]')?.dataset.act;
            if (!act) return;
            // 대화상자나 설정 화면을 여는 동작은 패널을 먼저 닫아 겹치지 않게 한다.
            if (act !== 'undo') close();
            if (act !== 'close') actions[act]();
        });
        parts.enabled.addEventListener('change', () => actions.setEnabled(parts.enabled.checked));
        parts.seed.addEventListener('change', () => actions.setSeedLock(parts.seed.checked));
        parts.profile.addEventListener('change', () => actions.setManualProfile(parts.profile.value));
        panel.addEventListener('keydown', event => {
            if (event.key !== 'Escape') return;
            event.stopPropagation();
            close();
            button?.focus();
        });
        document.body.append(panel);
    }

    /** 어떤 화면에서도 패널 전체가 보이도록 입력창 위에 맞추고, 자리가 모자라면 높이를 줄인다. */
    function place() {
        if (!panel || panel.hidden) return;
        const view = window.visualViewport, zoomed = view && Math.abs(view.scale - 1) > 0.01;
        const screenTop = view && !zoomed ? view.offsetTop : 0;
        const screenBottom = screenTop + (view && !zoomed ? view.height : window.innerHeight);
        const width = document.documentElement.clientWidth || window.innerWidth;
        const bar = document.getElementById('top-settings-holder')?.getBoundingClientRect();
        const ceiling = (bar?.height && bar.height < 100 && bar.top <= screenTop + 1 ? Math.max(screenTop, bar.bottom) : screenTop) + GAP;
        const form = document.getElementById('form_sheld')?.getBoundingClientRect();
        // 불러오는 중이거나 숨겨져서 입력창 위치를 믿을 수 없으면 화면 아래를 기준으로 한다.
        const line = form?.height && form.top > screenTop ? Math.min(form.top, screenBottom) : screenBottom;
        // 입력창이 화면을 거의 채웠으면 입력창 위로 겹쳐서라도 쓸 만한 높이를 남긴다.
        const floor = Math.min(screenBottom - GAP, Math.max(line - GAP, ceiling + MIN_HEIGHT));
        Object.assign(panel.style, { width: `${window.innerWidth <= 600 ? width - GAP * 2 : Math.min(330, width - GAP * 2)}px`, maxHeight: `${Math.max(0, Math.min(MAX_HEIGHT, floor - ceiling))}px`, bottom: '0px', left: '0px' });
        // ST는 모바일에서 문서 높이가 0이라 bottom의 기준이 화면 아래가 아니다. 실제 위치를 재서 맞춘다.
        const origin = panel.getBoundingClientRect();
        const anchor = button?.getClientRects().length ? button.getBoundingClientRect().left : (width - origin.width) / 2;
        const left = Math.max(GAP, Math.min(anchor, width - origin.width - GAP));
        panel.style.bottom = `${origin.bottom - floor}px`;
        panel.style.left = `${left - origin.left}px`;
    }

    // 답변을 받거나 채팅을 불러오면 입력창과 패널의 크기가 바뀐다. 그때마다 다시 맞춘다.
    const sizes = new ResizeObserver(place);
    function follow(on) {
        const method = on ? 'addEventListener' : 'removeEventListener';
        for (const target of [window, window.visualViewport]) target?.[method]('resize', place);
        window.visualViewport?.[method]('scroll', place);
        sizes.disconnect();
        if (on) for (const node of [panel, ...['form_sheld', 'sheld'].map(id => document.getElementById(id))]) if (node) sizes.observe(node);
    }

    const outside = event => {
        if (panel.contains(event.target) || button?.contains(event.target)) return;
        close();
    };

    function open() {
        if (!panel) build();
        panel.hidden = false;
        render();
        place();
        button?.setAttribute('aria-expanded', 'true');
        follow(true);
        document.addEventListener('pointerdown', outside, true);
        panel.focus({ preventScroll: true });
    }

    function close() {
        if (!panel || panel.hidden) return;
        panel.hidden = true;
        button?.setAttribute('aria-expanded', 'false');
        follow(false);
        document.removeEventListener('pointerdown', outside, true);
    }

    function activityText({ startedAt, waiting }) {
        const seconds = Math.max(0, Math.round((Date.now() - startedAt) / 1000));
        return `그리는 중 · ${seconds}초${waiting ? ` · 대기 ${waiting}장` : ''}`;
    }

    function render() {
        const state = getState();
        const { style, activity } = state;
        if (button) {
            button.hidden = !state.showButton;
            button.classList.toggle('is-on', state.enabled);
            button.classList.toggle('is-busy', !!activity);
            button.title = activity ? '오토픽 · 그리는 중' : `오토픽 · ${state.enabled ? '자동 생성 켜짐' : '자동 생성 꺼짐'} · ${styleStateText(style)}`;
            button.setAttribute('aria-label', button.title);
        }
        // 경과 시간 표시는 패널이 열려 있을 때만 갱신한다.
        clearTimeout(timer);
        if (!panel || panel.hidden) return;
        panel.className = `ap-root ap-quick theme-${state.theme}`;
        parts.activity.hidden = !activity;
        if (activity) { parts.activity.textContent = activityText(activity); timer = setTimeout(render, 1000); }
        parts.enabled.checked = state.enabled;
        parts.mode.textContent = state.modeText;
        renderStylePicker(parts.picker, style, {
            onPick: actions.pickStyle, onClear: actions.clearStyle,
            onGallery: () => { close(); actions.openGallery(); },
        });
        parts.undo.hidden = !style.canUndo;
        if (style.canUndo) parts.undo.firstElementChild.textContent = `이전: ${style.canUndo}`;
        parts.direct.hidden = !style.direct;
        for (const node of parts.sizes.children) node.setAttribute('aria-pressed', String(node.dataset.size === state.size));
        parts.seed.checked = state.seedLocked;
        parts.seed.disabled = !state.seedLocked && state.seed === '';
        parts.seedText.textContent = state.seed === '' ? '그림의 새싹 버튼으로 저장' : `저장된 Seed ${state.seed}`;
        renderProfiles(state);
        renderRecent(state.showRecent ? state.recent : []);
    }

    function renderProfiles({ showProfile, profiles, manualProfile }) {
        parts.profileBox.hidden = !showProfile;
        if (!showProfile) return;
        // 그리는 동안 1초마다 다시 그린다. 펼쳐 둔 목록이 닫히지 않게 바뀐 때만 채운다.
        const signature = JSON.stringify(profiles);
        if (parts.profile.dataset.signature !== signature) {
            parts.profile.dataset.signature = signature;
            parts.profile.replaceChildren(...profiles.map(([id, name]) => new Option(name, id)));
        }
        if (parts.profile.value !== manualProfile) parts.profile.value = manualProfile;
    }

    function renderRecent(recent) {
        parts.recentBox.hidden = !recent.length;
        const signature = recent.map(item => item.src).join('\n');
        if (parts.recent.dataset.signature === signature) return;
        parts.recent.dataset.signature = signature;
        parts.recent.replaceChildren(...recent.map(item => {
            const node = el('button', 'ap-cover-item');
            node.type = 'button';
            node.title = item.style ? `${item.style} · 크게 보기` : '크게 보기';
            node.setAttribute('aria-label', node.title);
            const image = el('img');
            image.loading = 'lazy';
            image.alt = '';
            image.addEventListener('error', () => { node.remove(); actions.brokenRecent(item.src); }, { once: true });
            image.src = item.src;
            node.append(image);
            node.addEventListener('click', () => { close(); actions.openRecent(item); });
            return node;
        }));
    }

    return {
        mount() {
            const host = document.getElementById('leftSendForm');
            if (!host || document.getElementById('autopic_quick_button')) return;
            button = el('div', 'fa-solid fa-palette interactable');
            button.id = 'autopic_quick_button';
            button.tabIndex = 0;
            button.setAttribute('role', 'button');
            button.setAttribute('aria-expanded', 'false');
            button.addEventListener('click', () => { panel && !panel.hidden ? close() : open(); });
            host.append(button);
            render();
        },
        open, close, render,
    };
}
