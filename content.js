(function () {
    'use strict';

    console.log('[OmeTV Assistant Extension] 扩展已成功注入...');

    const CHAT_INPUT_SELECTOR = 'textarea, input[type="text"], input:not([type])';
    const hasExtensionStorage = typeof chrome !== 'undefined' && !!(chrome.storage && chrome.storage.local);
    const GLOBAL_SKIP_SELECTOR = '#ometv-assistant-panel, .oa-video-tag, .oa-translated-msg, .oa-engine-badge, .oa-toast';

    function escapeHtml(value) {
        return String(value == null ? '' : value)
            .replace(/&/g, '&amp;')
            .replace(/</g, '&lt;')
            .replace(/>/g, '&gt;')
            .replace(/"/g, '&quot;')
            .replace(/'/g, '&#39;');
    }

    function legacyLocalGet(key) {
        try { return localStorage.getItem(key) || ''; } catch (e) { return ''; }
    }

    function storageGet(keys) {
        return new Promise((resolve) => {
            if (hasExtensionStorage) {
                chrome.storage.local.get(keys, (res) => resolve(res || {}));
            } else {
                const res = {};
                keys.forEach((key) => {
                    const value = legacyLocalGet(key);
                    if (value) res[key] = value;
                });
                resolve(res);
            }
        });
    }

    function storageSet(values) {
        if (hasExtensionStorage) {
            chrome.storage.local.set(values);
        } else {
            Object.keys(values).forEach((key) => {
                try { localStorage.setItem(key, values[key]); } catch (e) {}
            });
        }
    }

    function isEditableTarget(el) {
        return !!el && (el.isContentEditable || (el.matches && el.matches('textarea, input, select, [contenteditable="true"]')));
    }

    // 状态控制
    const state = {
        autoTranslateSend: true,    // 中文输入自动翻成日文发送
        autoTranslateRecv: true,    // 收到消息自动翻译成中文
        isTranslating: false,
        engine: legacyLocalGet('oa_engine') || 'deepl', // 默认启用 DeepL 引擎
        deeplKey: legacyLocalGet('oa_deepl_key') || '',
        lastSentInfo: null // 记录最后一次发送的翻译信息: { original, translated, engine }
    };

    // DeepL 翻译调度：优先走 Chrome Background Service Worker 彻底绕过网页 CORS
    async function translateWithDeepL(text, targetLang, apiKey) {
        // 如果在 Chrome 扩展环境下，通过 Background 发送，完美免跨域限制
        if (typeof chrome !== 'undefined' && chrome.runtime && chrome.runtime.sendMessage && chrome.runtime.id) {
            return new Promise((resolve, reject) => {
                chrome.runtime.sendMessage({
                    action: 'TRANSLATE_DEEPL',
                    text: text,
                    targetLang: targetLang,
                    key: apiKey
                }, (response) => {
                    if (chrome.runtime.lastError) {
                        return reject(new Error(chrome.runtime.lastError.message));
                    }
                    if (response && response.success) {
                        resolve(response.text);
                    } else {
                        reject(new Error(response?.error || 'Background 处理失败'));
                    }
                });
            });
        }

        // 备用：如果在本地测试沙盒中，通过本地轻量服务直通 DeepL
        try {
            const localRes = await fetch('http://localhost:8080/api/deepl', {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({
                    text: text,
                    target_lang: targetLang,
                    key: apiKey
                })
            });
            if (localRes.ok) {
                const localData = await localRes.json();
                if (localData.success) return localData.text;
            }
        } catch (e) {
            // 本地服务未开则走直连
        }

        // 兜底：直连尝试
        const url = 'https://api-free.deepl.com/v2/translate';
        const res = await fetch(url, {
            method: 'POST',
            headers: {
                'Authorization': `DeepL-Auth-Key ${apiKey}`,
                'Content-Type': 'application/json'
            },
            body: JSON.stringify({
                text: [text],
                target_lang: targetLang.toUpperCase()
            })
        });
        if (!res.ok) throw new Error(`DeepL HTTP ${res.status}`);
        const data = await res.json();
        return data.translations[0].text;
    }

    // Google Translate 公共接口（失败时抛出异常，绝不返回伪造译文发送给对方）
    async function translateWithGoogle(text, from = 'auto', to = 'ja') {
        const url = `https://translate.googleapis.com/translate_a/single?client=gtx&sl=${from}&tl=${to}&dt=t&q=${encodeURIComponent(text)}`;
        const res = await fetch(url);
        if (!res.ok) throw new Error(`Google 翻译 HTTP ${res.status}`);
        const data = await res.json();
        let result = '';
        if (data && data[0]) {
            data[0].forEach(item => { if (item[0]) result += item[0]; });
        }
        if (!result) throw new Error('Google 翻译返回为空');
        return result;
    }

    // 综合调度器 (支持自动回退并返回引擎信息)
    async function translateTextWithMeta(text, from = 'auto', to = 'ja') {
        if (!text || !text.trim()) return { text, engine: '无' };
        
        // 尝试 DeepL
        if (state.engine === 'deepl' && state.deeplKey.trim()) {
            try {
                const targetLang = to.startsWith('zh') ? 'ZH' : 'JA';
                const result = await translateWithDeepL(text, targetLang, state.deeplKey.trim());
                if (result) return { text: result, engine: 'DeepL' };
            } catch (err) {
                console.warn('[OmeTV Assistant] DeepL 翻译失败，自动回退到 Google 引擎:', err);
                showToast('⚠️ DeepL 接口异常，已临时回退到 Google 翻译');
            }
        }
        
        // Google 引擎
        const gResult = await translateWithGoogle(text, from, to);
        return { text: gResult, engine: 'Google' };
    }

    async function translateText(text, from = 'auto', to = 'ja') {
        const res = await translateTextWithMeta(text, from, to);
        return res.text;
    }

    // 判断是否包含中文字符
    function containsChinese(str) {
        return /[\u4e00-\u9fa5]/.test(str);
    }

    // 常用日语快速破冰语录
    const phrases = [
        { text: "日本語を勉強中です！よろしくお願いします！", label: "🔰 自我介绍 (正在学日语)" },
        { text: "少し日本語で話しませんか？🇯🇵", label: "💬 邀请 (能用日语聊聊吗)" },
        { text: "こんにちは！中国から来ました！", label: "👋 问好 (你好，来自中国)" },
        { text: "私の日本語の発音、大丈夫ですか？", label: "👂 请教发音 (我发音自然吗)" },
        { text: "アニメや日本食が大好きです！おすすめありますか？", label: "🍜 话题 (喜欢动漫美食，求推荐)" },
        { text: "すみません、もう一度ゆっくり言ってもらえますか？", label: "🐢 没听清 (能慢点再说一遍吗)" }
    ];

    // 构建界面
    function createUI() {
        if (document.getElementById('ometv-assistant-panel')) return;

        const panel = document.createElement('div');
        panel.id = 'ometv-assistant-panel';

        panel.innerHTML = `
            <div class="oa-header">
                <span>🇯🇵 OmeTV 日语交流助手</span>
                <span class="oa-header-btn" id="oa-minimize-btn" title="最小化">➖</span>
            </div>
            <div class="oa-toggles">
                <div class="oa-toggle-item" id="oa-toggle-send">
                    <span>中文输入 ➜ 自动转日文发送</span>
                    <div class="oa-switch active"><div class="oa-switch-knob"></div></div>
                </div>
                <div class="oa-toggle-item" id="oa-toggle-recv">
                    <span>对方日文 ➜ 自动附带中文释义</span>
                    <div class="oa-switch active"><div class="oa-switch-knob"></div></div>
                </div>
                <!-- 翻译引擎切换 -->
                <div class="oa-engine-box" style="margin-top: 6px; padding: 8px; background: rgba(255,255,255,0.06); border-radius: 8px;">
                    <div style="display: flex; justify-content: space-between; align-items: center; margin-bottom: 6px;">
                        <span style="font-size: 11px; opacity: 0.8;">翻译引擎：</span>
                        <select id="oa-engine-select" style="background: #2c2c30; color: #fff; border: 1px solid #444; border-radius: 4px; padding: 2px 6px; font-size: 11.5px; outline: none; cursor: pointer;">
                            <option value="google" ${state.engine === 'google' ? 'selected' : ''}>Google (免配免费)</option>
                            <option value="deepl" ${state.engine === 'deepl' ? 'selected' : ''}>DeepL (极地道)</option>
                        </select>
                    </div>
                    <div id="oa-deepl-config" style="display: none;">
                        <input type="password" id="oa-deepl-input" value="" placeholder="在此粘贴你的 DeepL Key (:fx)" autocomplete="off" style="width: 100%; box-sizing: border-box; background: #1c1c20; border: 1px solid #555; color: #fff; padding: 4px 6px; border-radius: 4px; font-size: 11px; outline: none;" />
                    </div>
                </div>
            </div>
            <div class="oa-phrases-title">一键破冰常用语 (点击直接发送)</div>
            <div class="oa-phrases-list">
                ${phrases.map((p, index) => `<button class="oa-phrase-btn" data-index="${index}" title="${p.text}">${p.label}</button>`).join('')}
            </div>
            <div class="oa-tip">
                快捷键：按 <b>方向键 →</b> 或 <b>Option + N</b> 快速切人<br>
                输入中文直接回车，即自动翻成日语发送！
            </div>
        `;

        document.body.appendChild(panel);

        // 最小化 / 展开
        const minBtn = panel.querySelector('#oa-minimize-btn');
        minBtn.onclick = (e) => {
            e.stopPropagation();
            panel.classList.toggle('minimized');
            minBtn.textContent = panel.classList.contains('minimized') ? '➕' : '➖';
        };

        panel.onclick = () => {
            if (panel.classList.contains('minimized')) {
                panel.classList.remove('minimized');
                minBtn.textContent = '➖';
            }
        };

        // 开关切换
        const sendToggle = panel.querySelector('#oa-toggle-send');
        sendToggle.onclick = () => {
            state.autoTranslateSend = !state.autoTranslateSend;
            sendToggle.querySelector('.oa-switch').classList.toggle('active', state.autoTranslateSend);
        };

        const recvToggle = panel.querySelector('#oa-toggle-recv');
        recvToggle.onclick = () => {
            state.autoTranslateRecv = !state.autoTranslateRecv;
            recvToggle.querySelector('.oa-switch').classList.toggle('active', state.autoTranslateRecv);
        };

        // 引擎切换与 DeepL Key 保存
        const engineSelect = panel.querySelector('#oa-engine-select');
        const deeplConfig = panel.querySelector('#oa-deepl-config');
        const deeplInput = panel.querySelector('#oa-deepl-input');

        syncSettingsUI();

        engineSelect.onchange = (e) => {
            state.engine = e.target.value;
            storageSet({ oa_engine: state.engine });
            deeplConfig.style.display = state.engine === 'deepl' ? 'block' : 'none';
            showToast(`已切换为 ${state.engine === 'deepl' ? 'DeepL' : 'Google'} 引擎`);
        };

        deeplInput.oninput = (e) => {
            state.deeplKey = e.target.value.trim();
            storageSet({ oa_deepl_key: state.deeplKey });
        };

        // 一键发送常用语
        panel.querySelectorAll('.oa-phrase-btn').forEach(btn => {
            btn.onclick = () => {
                const idx = parseInt(btn.getAttribute('data-index'), 10);
                const phrase = phrases[idx].text;
                sendMessage(phrase);
            };
        });
    }

    function syncSettingsUI() {
        const engineSelect = document.getElementById('oa-engine-select');
        const deeplConfig = document.getElementById('oa-deepl-config');
        const deeplInput = document.getElementById('oa-deepl-input');
        if (engineSelect) engineSelect.value = state.engine;
        if (deeplConfig) deeplConfig.style.display = state.engine === 'deepl' ? 'block' : 'none';
        if (deeplInput) deeplInput.value = state.deeplKey;
    }

    async function loadPersistedSettings() {
        const stored = await storageGet(['oa_engine', 'oa_deepl_key']);
        let engine = stored.oa_engine || '';
        let deeplKey = stored.oa_deepl_key || '';

        if (hasExtensionStorage) {
            // 旧版把 DeepL Key 存在网页 localStorage（页面脚本可读），迁移到扩展私有存储
            const legacyEngine = legacyLocalGet('oa_engine');
            const legacyKey = legacyLocalGet('oa_deepl_key');
            const toSet = {};
            if (!engine && legacyEngine) { engine = legacyEngine; toSet.oa_engine = legacyEngine; }
            if (!deeplKey && legacyKey) { deeplKey = legacyKey; toSet.oa_deepl_key = legacyKey; }
            if (Object.keys(toSet).length > 0) storageSet(toSet);
            if (legacyEngine || legacyKey) {
                try {
                    localStorage.removeItem('oa_engine');
                    localStorage.removeItem('oa_deepl_key');
                } catch (e) {}
            }
        }

        if (engine === 'google' || engine === 'deepl') state.engine = engine;
        if (typeof deeplKey === 'string') state.deeplKey = deeplKey;
        syncSettingsUI();
    }

    function findSendButton() {
        return document.querySelector('#chat-send-btn, button[type="submit"], .chat__send, [class*="send-btn" i], [class*="send_btn" i], [class*="button_send" i]');
    }

    function submitInput(inputEl, expectedText) {
        const enterDown = new KeyboardEvent('keydown', { key: 'Enter', code: 'Enter', keyCode: 13, which: 13, bubbles: true, cancelable: true });
        inputEl.dispatchEvent(enterDown);

        // 若站点没有响应回车，再兜底点击发送按钮；已发送/清空时绝不重复点击
        setTimeout(() => {
            if (inputEl.value.trim() !== expectedText.trim()) return;
            const sendBtn = findSendButton();
            if (sendBtn) sendBtn.click();
        }, 90);
    }

    // 给自己刚发出的消息气泡附加极简翻译来源徽章
    function attachEngineBadgeToSentBubble() {
        if (!state.lastSentInfo) return;
        const info = state.lastSentInfo;

        const bubbles = document.querySelectorAll('.message-bubble.you, [class*="my" i], [class*="you" i], .chat__message--outgoing');
        const lastBubble = bubbles.length > 0 ? bubbles[bubbles.length - 1] : null;

        if (lastBubble && !lastBubble.querySelector('.oa-engine-badge')) {
            const badge = document.createElement('div');
            badge.className = 'oa-engine-badge';
            badge.innerHTML = `
                <span class="oa-engine-pill">${escapeHtml(info.engine)}</span>
                <span class="oa-original-text">原: ${escapeHtml(info.original)}</span>
            `;
            lastBubble.appendChild(badge);
        }
    }
    function sendMessage(text) {
        const inputEl = document.querySelector(CHAT_INPUT_SELECTOR);
        if (!inputEl) {
            console.warn('[OmeTV Assistant] 未找到聊天输入框');
            return;
        }

        inputEl.focus();
        inputEl.value = text;
        inputEl.dispatchEvent(new Event('input', { bubbles: true }));
        inputEl.dispatchEvent(new Event('change', { bubbles: true }));
        submitInput(inputEl, text);
    }

    // 拦截聊天输入框的键盘事件（中文转日文）
    function setupInputInterceptor() {
        document.addEventListener('keydown', async (e) => {
            const target = e.target;
            if (!target || !target.matches(CHAT_INPUT_SELECTOR)) return;
            if (e.key !== 'Enter' || e.shiftKey || e.isComposing || e.keyCode === 229 || state.isTranslating) return;
            if (!state.autoTranslateSend) return;

            const originalText = target.value.trim();
            if (!originalText || !containsChinese(originalText)) return;

            // 阻止立即发送
            e.preventDefault();
            e.stopPropagation();

            state.isTranslating = true;
            target.disabled = true;
            const prevPlaceholder = target.placeholder;
            target.placeholder = '正在翻译为日文中... 🇯🇵';

            try {
                const meta = await translateTextWithMeta(originalText, 'zh-CN', 'ja');
                state.lastSentInfo = {
                    original: originalText,
                    translated: meta.text,
                    engine: meta.engine
                };

                target.disabled = false;
                target.value = meta.text;
                target.dispatchEvent(new Event('input', { bubbles: true }));
                target.dispatchEvent(new Event('change', { bubbles: true }));
                submitInput(target, meta.text);

                // 短暂延时后，在页面上自己刚发出的消息气泡旁打上小标签
                setTimeout(attachEngineBadgeToSentBubble, 120);
            } catch (err) {
                console.warn('[OmeTV Assistant] 翻译失败，保留原文未发送:', err);
                showToast('⚠️ 翻译失败，请检查网络或切换翻译引擎');
            } finally {
                target.disabled = false;
                target.placeholder = prevPlaceholder;
                target.focus();
                state.isTranslating = false;
            }
        }, true);
    }

    // 监听对方消息并自动附加中文翻译 (排除自己发送的消息和用户名干扰)
    function setupMessageObserver() {
        const observer = new MutationObserver((mutations) => {
            if (!state.autoTranslateRecv) return;

            for (const mutation of mutations) {
                for (const node of mutation.addedNodes) {
                    if (node.nodeType !== Node.ELEMENT_NODE) continue;

                    // 过滤自身插件、翻译标签与状态贴纸，必须严格排除自己发出的消息
                    if (node.closest(GLOBAL_SKIP_SELECTOR) ||
                        node.classList?.contains('you') ||
                        node.closest('.you, [class*="outgoing" i]') ||
                        node.querySelector('.oa-translated-msg')) {
                        continue;
                    }

                    // 仅提取纯净的消息文本（过滤掉发送者昵称如 "Stranger", "You" 等）
                    const clone = node.cloneNode(true);
                    clone.querySelectorAll('.msg-sender, .sender, [class*="author" i], .oa-engine-badge, .oa-translated-msg').forEach(el => el.remove());
                    const text = (clone.textContent || '').trim();

                    if (!text || text.length < 2 || node.dataset.oaTranslated) continue;
                    if (containsChinese(text)) continue;

                    node.dataset.oaTranslated = 'true';

                    // 异步调用翻译成中文并使用极简现代结构呈现（textContent 防注入）
                    translateTextWithMeta(text, 'auto', 'zh-CN').then((res) => {
                        if (res && res.text && res.text !== text) {
                            const sub = document.createElement('div');
                            sub.className = 'oa-translated-msg';
                            const label = document.createElement('span');
                            label.className = 'oa-trans-label';
                            label.textContent = res.engine;
                            const content = document.createElement('span');
                            content.className = 'oa-trans-content';
                            content.textContent = res.text;
                            sub.appendChild(label);
                            sub.appendChild(content);
                            node.appendChild(sub);
                        }
                    }).catch((err) => {
                        delete node.dataset.oaTranslated;
                        console.warn('[OmeTV Assistant] 接收消息翻译失败:', err);
                    });
                }
            }
        });

        observer.observe(document.body, { childList: true, subtree: true });
    }

    // 快捷键支持 (适配 Mac 系统)
    function setupShortcuts() {
        window.addEventListener('keydown', (e) => {
            const isTyping = isEditableTarget(e.target);

            // 1. 方向键右键 → (不在输入框且无修饰键时切人)
            // 2. Option + N (使用 e.code === 'KeyN' 兼容 Mac 输入法)，
            //    不再占用 Cmd + N（Chrome 新建窗口快捷键）
            const isMacNext =
                (!isTyping && !e.metaKey && !e.ctrlKey && !e.altKey && (e.key === 'ArrowRight' || e.code === 'ArrowRight')) ||
                (e.altKey && !e.metaKey && !e.ctrlKey && (e.code === 'KeyN' || e.key === 'n' || e.key === 'N' || e.key === 'Dead'));

            if (!isMacNext) return;

            // 优先查找测试页和真实 OmeTV 的 Next 按钮，避免误点其他类型按钮
            let nextBtn = document.querySelector('#mock-next-btn');
            if (!nextBtn) {
                nextBtn = Array.from(document.querySelectorAll('button, [role="button"]')).find(b => {
                    const t = (b.innerText || b.textContent || '').toLowerCase();
                    return t.includes('next') || t.includes('次へ') || t.includes('skip');
                });
            }

            if (nextBtn) {
                e.preventDefault();
                e.stopPropagation();
                nextBtn.click();
                showToast('⏭️ 已触发切人 (Next)');
                console.log('[OmeTV Assistant] 快捷键触发 Next 成功');
            }
        }, true);
    }

    // 轻量提示条
    function showToast(msg) {
        let toast = document.getElementById('oa-toast');
        if (!toast) {
            toast = document.createElement('div');
            toast.id = 'oa-toast';
            toast.style.cssText = `
                position: fixed;
                top: 70px;
                left: 50%;
                transform: translateX(-50%);
                background: rgba(0, 0, 0, 0.85);
                color: #fff;
                padding: 8px 16px;
                border-radius: 20px;
                font-size: 13px;
                z-index: 10000000;
                pointer-events: none;
                transition: opacity 0.2s;
                border: 1px solid rgba(255,255,255,0.2);
            `;
            document.body.appendChild(toast);
        }
        toast.textContent = msg;
        toast.style.opacity = '1';
        clearTimeout(toast._timer);
        toast._timer = setTimeout(() => { toast.style.opacity = '0'; }, 1200);
    }

    // 视频画面添加“正在学日语中”贴纸
    function setupVideoBadge() {
        setInterval(() => {
            const videos = document.querySelectorAll('video');
            if (videos.length > 0) {
                videos.forEach((v) => {
                    const parent = v.parentElement;
                    if (parent && !parent.querySelector('.oa-video-tag')) {
                        const tag = document.createElement('div');
                        tag.className = 'oa-video-tag';
                        tag.textContent = '🔰 日本語勉強中 / Beginner';
                        parent.style.position = 'relative';
                        parent.appendChild(tag);
                    }
                });
            }
        }, 2000);
    }

    // 启动
    function init() {
        createUI();
        loadPersistedSettings();
        setupInputInterceptor();
        setupMessageObserver();
        setupShortcuts();
        setupVideoBadge();
    }

    if (document.readyState === 'loading') {
        document.addEventListener('DOMContentLoaded', init);
    } else {
        init();
    }
})();
