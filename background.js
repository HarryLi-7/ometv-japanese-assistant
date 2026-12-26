// OmeTV Assistant - Background Service Worker
// 在后台环境中发起 API 请求，彻底绕过浏览器的网页 CORS 限制

function getDeepLEndpoint(key) {
    // DeepL 免费版 Key 以 :fx 结尾，付费版使用 api.deepl.com
    return String(key || '').trim().endsWith(':fx')
        ? 'https://api-free.deepl.com/v2/translate'
        : 'https://api.deepl.com/v2/translate';
}

chrome.runtime.onMessage.addListener((request, sender, sendResponse) => {
    if (!request || request.action !== 'TRANSLATE_DEEPL') return;

    const key = typeof request.key === 'string' ? request.key.trim() : '';
    const text = typeof request.text === 'string' ? request.text : '';
    const targetLang = request.targetLang === 'ZH' ? 'ZH' : 'JA';

    if (!key || !text) {
        sendResponse({ success: false, error: '缺少 DeepL Key 或待翻译文本' });
        return;
    }

    fetch(getDeepLEndpoint(key), {
        method: 'POST',
        headers: {
            'Authorization': `DeepL-Auth-Key ${key}`,
            'Content-Type': 'application/json'
        },
        body: JSON.stringify({
            text: [text],
            target_lang: targetLang
        })
    })
    .then(async (res) => {
        if (!res.ok) {
            const errText = await res.text();
            throw new Error(`DeepL API 错误 [HTTP ${res.status}]: ${errText}`);
        }
        return res.json();
    })
    .then((data) => {
        if (data && data.translations && data.translations[0]) {
            sendResponse({ success: true, text: data.translations[0].text });
        } else {
            sendResponse({ success: false, error: '未获取到翻译结果' });
        }
    })
    .catch((err) => {
        console.error('[Background] DeepL 请求失败:', err);
        sendResponse({ success: false, error: err.message });
    });

    return true; // 保持异步消息通道开启
});
