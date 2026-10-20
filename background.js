// OmeTV Assistant - Background Service Worker
// 在后台环境中发起 API 请求，彻底绕过浏览器的网页 CORS 限制

chrome.runtime.onMessage.addListener((request, sender, sendResponse) => {
    if (request.action === 'TRANSLATE_DEEPL') {
        fetch('https://api-free.deepl.com/v2/translate', {
            method: 'POST',
            headers: {
                'Authorization': `DeepL-Auth-Key ${request.key}`,
                'Content-Type': 'application/json'
            },
            body: JSON.stringify({
                text: [request.text],
                target_lang: request.targetLang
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
    }
});
