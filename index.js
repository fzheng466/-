import { extension_settings, getContext } from "../../../extensions.js";
import { saveSettingsDebounced, eventSource, event_types } from "../../../../script.js";

// --- Constants and Configuration ---
const EXTENSION_NAME = "comfyui-generator";
const DEFAULT_SETTINGS = {
    enabled: true,
    comfyui_url: "http://127.0.0.1:8188",
    workflow_json: "",
    prompt_placeholder: "%positive%",
    custom_tags: "", // 用户自定义提示词
    generated_audio: [], // 添加音频存储数组
    output_type: 'audio' // 输出类型: 'audio'
};

// 提示词提取正则 - 支持语音生成
const AUDIO_PROMPT_REGEX = /video###([\s\S]*?)###/gi;

// WebSocket连接管理
const wsConnections = new Map();

// --- Utility Functions ---

/**
 * @function loadSettings
 * @description 加载插件设置，如果不存在则使用默认设置。
 * 确保所有默认设置都存在于当前设置中。
 */
function loadSettings() {
    console.log(`[${EXTENSION_NAME}] Loading settings...`);

    if (!extension_settings[EXTENSION_NAME]) {
        console.log(`[${EXTENSION_NAME}] No existing settings found, using defaults`);
        extension_settings[EXTENSION_NAME] = { ...DEFAULT_SETTINGS };
        saveSettingsDebounced();
    } else {
        // 确保所有默认设置都存在
        let needsSave = false;
        for (const [key, value] of Object.entries(DEFAULT_SETTINGS)) {
            if (extension_settings[EXTENSION_NAME][key] === undefined) {
                extension_settings[EXTENSION_NAME][key] = value;
                needsSave = true;
            }
        }

        if (needsSave) {
            saveSettingsDebounced();
        }
    }

    console.log(`[${EXTENSION_NAME}] Settings loaded:`, extension_settings[EXTENSION_NAME]);
}

/**
 * @function getRequestHeaders
 * @description 获取请求头，尝试包含CSRF token。
 * @returns {object} 请求头对象。
 */
function getRequestHeaders() {
    const headers = {
        'Content-Type': 'application/json'
    };

    // 尝试获取CSRF token
    try {
        const csrfToken = $('meta[name="csrf-token"]').attr('content') ||
                         $('input[name="_token"]').val() ||
                         window.csrf_token;

        if (csrfToken) {
            headers['X-CSRF-TOKEN'] = csrfToken;
        }
    } catch (error) {
        console.log(`[${EXTENSION_NAME}] Could not get CSRF token:`, error);
    }

    return headers;
}

/**
 * @function connectWebSocket
 * @description 连接到ComfyUI的WebSocket服务。
 * @param {string} clientId - 客户端ID。
 * @param {function} onError - 发生错误时的回调函数。
 * @returns {WebSocket|null} WebSocket实例或null。
 */
function connectWebSocket(clientId, onError) {
    const settings = extension_settings[EXTENSION_NAME];
    const wsUrl = settings.comfyui_url.replace('http://', 'ws://').replace('https://', 'wss://') + '/ws?clientId=' + clientId;

    console.log(`[${EXTENSION_NAME}] Connecting to WebSocket: ${wsUrl}`);

    try {
        const ws = new WebSocket(wsUrl);
        wsConnections.set(clientId, ws);

        ws.onopen = function() {
            console.log(`[${EXTENSION_NAME}] WebSocket connected for client: ${clientId}`);
        };

        ws.onmessage = function(event) {
            try {
                const data = JSON.parse(event.data);

                // 过滤掉不需要的消息类型
                if (data.type === 'crystools.monitor' ||
                    data.type === 'status' ||
                    data.type === 'progress') {
                    return; // 静默处理这些消息
                }

                console.log(`[${EXTENSION_NAME}] WebSocket message:`, data);

                if (data.type === 'executed' && data.data.output) {
                    console.log(`[${EXTENSION_NAME}] Output received:`, data.data.output);
                    
                    // 处理音频输出
                    console.log(`[${EXTENSION_NAME}] Checking audio output:`, data.data.output);
                    
                    let audioFiles = [];
                    
                    // 检查音频输出
                    if (data.data.output.audio) {
                        // 只处理最终的 MP3 文件，忽略临时文件
                        audioFiles = data.data.output.audio.filter(f => 
                            !f.filename.includes('temp') && // 排除临时文件
                            f.type === 'output' && // 确保是最终输出
                            f.filename.endsWith('.mp3') // 只处理 MP3 文件
                        );
                    }
                    
                    console.log(`[${EXTENSION_NAME}] Audio files found:`, audioFiles);
                    
                    if (audioFiles && audioFiles.length > 0) {
                        onAudioGenerated(audioFiles);
                    } else {
                        console.error(`[${EXTENSION_NAME}] No audio files found in output`);
                        onError('未在输出中找到音频文件');
                    }
                } else if (data.type === 'execution_error') {
                    console.error(`[${EXTENSION_NAME}] Execution error:`, data.data);
                    onError('生成过程中发生错误: ' + (data.data.exception_message || '未知错误'));
                }
            } catch (error) {
                console.error(`[${EXTENSION_NAME}] WebSocket message parse error:`, error);
            }
        };

        ws.onerror = function(error) {
            console.error(`[${EXTENSION_NAME}] WebSocket error:`, error);
            onError('WebSocket连接错误');
        };

        ws.onclose = function(event) {
            console.log(`[${EXTENSION_NAME}] WebSocket closed for client: ${clientId}`, event);
            wsConnections.delete(clientId);
        };

        return ws;
    } catch (error) {
        console.error(`[${EXTENSION_NAME}] Failed to create WebSocket:`, error);
        onError('无法创建WebSocket连接');
        return null;
    }
}

/**
 * @function showCustomConfirm
 * @description 显示自定义确认模态框。
 * @param {string} message - 确认消息。
 * @param {function} onConfirm - 用户点击确认后的回调。
 * @param {function} onCancel - 用户点击取消后的回调。
 */
function showCustomConfirm(message, onConfirm, onCancel = () => {}) {
    $('#custom-confirm-modal').remove(); // 移除现有的模态框

    const modalHtml = `
        <div id="custom-confirm-modal" style="
            position: fixed;
            top: 0;
            left: 0;
            width: 100%;
            height: 100%;
            background: rgba(0,0,0,0.7);
            z-index: 10001;
            display: flex;
            justify-content: center;
            align-items: center;
        ">
            <div style="
                background: #333;
                padding: 25px;
                border-radius: 8px;
                box-shadow: 0 5px 15px rgba(0,0,0,0.5);
                text-align: center;
                color: white;
                max-width: 400px;
                width: 90%;
            ">
                <p style="margin-bottom: 20px; font-size: 16px; line-height: 1.5;">${message}</p>
                <button id="confirm-yes-btn" style="
                    padding: 10px 20px;
                    margin: 0 10px;
                    background: #28a745;
                    color: white;
                    border: none;
                    border-radius: 5px;
                    cursor: pointer;
                    font-size: 14px;
                ">确定</button>
                <button id="confirm-no-btn" style="
                    padding: 10px 20px;
                    margin: 0 10px;
                    background: #dc3545;
                    color: white;
                    border: none;
                    border-radius: 5px;
                    cursor: pointer;
                    font-size: 14px;
                ">取消</button>
            </div>
        </div>
    `;

    $('body').append(modalHtml);

    $('#confirm-yes-btn').on('click', function() {
        onConfirm();
        $('#custom-confirm-modal').remove();
    });

    $('#confirm-no-btn').on('click', function() {
        onCancel();
        $('#custom-confirm-modal').remove();
    });
}

/**
 * @function validateWorkflowJson
 * @description 验证ComfyUI工作流JSON的格式和内容。
 * @param {string} jsonString - 待验证的JSON字符串。
 * @returns {object} 包含valid状态和error信息的对象。
 */
function validateWorkflowJson(jsonString) {
    let cleanJson = '';

    try {
        if (!jsonString || !jsonString.trim()) {
            return { valid: false, error: '工作流JSON不能为空。请从ComfyUI导出有效的JSON。' };
        }

        cleanJson = jsonString.trim();

        if (cleanJson.charCodeAt(0) === 0xFEFF) {
            cleanJson = cleanJson.slice(1); // 移除BOM
        }

        // 临时替换占位符以进行JSON验证，避免因占位符导致解析失败
        let tempJson = cleanJson;
        const placeholderReplacements = [
            [/%positive%/g, '"temp_positive_placeholder"'],
            [/%negative%/g, '"temp_negative_placeholder"'],
            [/%seed%/g, '12345'],
            [/%width%/g, '512'],
            [/%height%/g, '512'],
            [/%steps%/g, '20'],
            [/%cfg%/g, '7.0'],
            [/%sampler%/g, '"euler"'],
            [/%scheduler%/g, '"normal"'],
            [/\{\{[^}]+\}\}/g, '"temp_placeholder"'], // 匹配 {{ANYTHING}}
            [/\[[^\]]+\]/g, '"temp_placeholder"'],   // 匹配 [ANYTHING]
            [/%[^%\s,}\]]+%/g, '"temp_placeholder"'], // 匹配 %ANYTHING%
        ];

        placeholderReplacements.forEach(([regex, replacement]) => {
            tempJson = tempJson.replace(regex, replacement);
        });

        const parsed = JSON.parse(tempJson);
        console.log(`[${EXTENSION_NAME}] JSON validation successful`);
        return { valid: true, parsed: parsed };

    } catch (error) {
        console.error(`[${EXTENSION_NAME}] JSON validation failed:`, error);

        let errorContext = '';
        if (error.message.includes('position')) {
            try {
                const position = parseInt(error.message.match(/position (\d+)/)?.[1]);
                if (position && cleanJson) {
                    const start = Math.max(0, position - 50);
                    const end = Math.min(cleanJson.length, position + 50);
                    const context = cleanJson.substring(start, end);
                    errorContext = `\n\n错误位置附近的内容:\n"${context}"`;
                }
            } catch (contextError) {
                console.warn(`[${EXTENSION_NAME}] 无法生成错误上下文:`, contextError);
            }
        }

        let errorMsg = `JSON格式错误: ${error.message}${errorContext}`;
        errorMsg += '\n\n常见解决方案:\n';
        errorMsg += '• 检查是否缺少逗号或有多余逗号。\n';
        errorMsg += '• 检查引号是否正确配对（特别是双引号 `"`）。\n';
        errorMsg += '• 检查花括号 `{}` 和方括号 `[]` 是否正确配对。\n';
        errorMsg += '• 避免在JSON中使用未转义的特殊字符。\n';
        errorMsg += '• 建议使用在线JSON验证器（如 JSONLint.com）检查格式。';

        return {
            valid: false,
            error: errorMsg
        };
    }
}

/**
 * @function generateClientId
 * @description 生成唯一的客户端ID。
 * @returns {string} 客户端ID。
 */
function generateClientId() {
    return 'comfyui_generator_' + Math.random().toString(36).substring(2, 15);
}

// --- UI Creation Functions ---

/**
 * @function createUI
 * @description 创建插件的UI按钮。
 */
function createUI() {
    console.log(`[${EXTENSION_NAME}] Creating UI...`);

    const waitForContainer = () => {
        const container = $('#data_bank_wand_container');
        if (container.length === 0) {
            console.log(`[${EXTENSION_NAME}] Container not ready, waiting...`);
            setTimeout(waitForContainer, 500);
            return;
        }

        if ($('#comfyui-generator-button').length > 0) {
            console.log(`[${EXTENSION_NAME}] Button already exists`);
            return;
        }

        const buttonHtml = `
        <div id="comfyui-generator-button" class="list-group-item flex-container flexGap5" title="ComfyUI语音助手">
            <span style="padding-top: 2px;"><i class="fa-solid fa-volume-high"></i></span>
            <span>语音助手</span>
        </div>`;

        container.append(buttonHtml);
        console.log(`[${EXTENSION_NAME}] Button created and added to container`);
    };

    waitForContainer();
}

/**
 * @function createPopup
 * @description 创建插件的设置弹窗。
 */
function createPopup() {
    console.log(`[${EXTENSION_NAME}] Creating popup...`);

    $('#comfyui-generator-popup').remove();

    const popupHtml = `
    <div id="comfyui-generator-popup" class="comfyui-generator-popup" style="
        position: fixed;
        top: 50%; /* 垂直居中 */
        left: 50%; /* 水平居中 */
        transform: translate(-50%, -50%); /* 精确居中 */
        width: 100%;
        height: 100%;
        background: rgba(0,0,0,0.7);
        z-index: 9999; /* 确保它在最上层 */
        display: flex; /* 用于居中内容 */
        justify-content: center;
        align-items: center;
        display: none; /* 默认隐藏 */
    ">
        <div class="comfyui-generator-popup-content" style="
            background: #222;
            padding: 20px;
            border-radius: 10px;
            box-shadow: none; 
            max-width: 600px; /* 调整最大宽度 */
            width: 90%; /* 确保在小屏幕上也能适应 */
            max-height: 90vh; /* 最大高度限制为视口高度的90% */
            overflow-y: auto; /* 内容溢出时显示滚动条 */
            color: #eee;
            position: relative;
        ">
            <div class="comfyui-generator-popup-title">
                <span>ComfyUI语音设置</span>
                <button id="comfyui-generator-popup-close" class="comfyui-generator-close-btn" style="float: right; background: none; border: none; font-size: 18px; cursor: pointer; color: #999;">×</button>
            </div>

            <div class="comfyui-generator-input-section">
                <label class="comfyui-generator-label">ComfyUI地址:</label>
                <input type="text" id="comfyui-url-input" placeholder="http://127.0.0.1:8188" class="comfyui-generator-input">
                <div class="comfyui-generator-hint">
                    ComfyUI服务器的地址，例如：http://127.0.0.1:8188 或您的云服务器地址。
                </div>
            </div>

            <div class="comfyui-generator-input-section">
                <label class="comfyui-generator-label">提示词占位符:</label>
                <input type="text" id="comfyui-placeholder-input" placeholder="%positive%" class="comfyui-generator-input">
                <div class="comfyui-generator-hint">
                    在工作流JSON中用于替换的占位符文本。常见格式：%positive%、{{PROMPT}}、[PROMPT]等。
                </div>
            </div>

            <div class="comfyui-generator-input-section">
                <label class="comfyui-generator-label">自定义提示词标签:</label>
                <input type="text" id="comfyui-custom-tags-input" placeholder="例如：masterpiece, best quality, ultra detailed" class="comfyui-generator-input">
                <div class="comfyui-generator-hint">
                    这些标签会自动添加到每次生成语音的提示词前面，用逗号分隔多个标签。
                </div>
            </div>

            <div class="comfyui-generator-input-section" style="margin: 0;">
                <label class="comfyui-generator-label">ComfyUI工作流JSON:</label>
                <textarea id="comfyui-workflow-input" placeholder="粘贴你的ComfyUI语音工作流JSON..." class="comfyui-generator-textarea" style="height: 350px;"></textarea>
                <div class="comfyui-generator-hint">
                    从ComfyUI界面导出的工作流JSON，确保其中包含上面设置的占位符。
                </div>
            </div>

            <div class="comfyui-generator-popup-footer">
                <button id="comfyui-save-settings-btn" class="comfyui-generator-btn">保存设置</button>
                <button id="comfyui-test-connection-btn" class="comfyui-generator-btn">测试连接</button>
                <button id="comfyui-generator-popup-close-footer" class="comfyui-generator-close-btn">关闭</button>
            </div>
        </div>
    </div>`;

    $('body').append(popupHtml);

    // Add event for the close button at the bottom
    $(document).on('click', '#comfyui-generator-popup-close-footer', function() {
        $('#comfyui-generator-popup').hide();
    });

    console.log(`[${EXTENSION_NAME}] Popup created with new layout`);
}

/**
 * @function addGenerateButton
 * @description 在消息元素中添加生成语音按钮。
 * @param {string} prompt - 原始提示词。
 * @param {jQuery} $messageElement - 消息的jQuery对象。
 */
function addGenerateButton(prompt, $messageElement) {
    // 生成唯一的按钮ID
    const buttonId = `comfyui-btn-${Date.now()}-${Math.random().toString(36).substr(2, 9)}`;

    console.log(`[${EXTENSION_NAME}] Adding generate button with ID: ${buttonId}`);
    console.log(`[${EXTENSION_NAME}] Prompt: ${prompt}`);

    const displayPrompt = prompt.length > 30 ? prompt.substring(0, 30) + '...' : prompt;

    const $button = $(`
        <button class="comfyui-generate-btn"
                data-prompt="${prompt}"
                data-id="${buttonId}"
                id="${buttonId}"
                title="点击生成语音"
                style="
                    margin: 5px 0;
                    padding: 8px 12px;
                    background: #28a745;
                    color: white;
                    border: none;
                    border-radius: 4px;
                    cursor: pointer;
                    font-size: 12px;
                    display: inline-flex;
                    align-items: center;
                    gap: 5px;
                ">
            <i class="fa-solid fa-volume-high"></i> 生成语音
        </button>
    `);

    // 绑定点击事件
    $button.on('click', function() {
        const $btn = $(this);
        const originalText = $btn.html();

        // 防止重复点击
        if ($btn.prop('disabled')) {
            return;
        }

        // 更新按钮状态
        $btn.prop('disabled', true)
            .html('<i class="fa-solid fa-spinner fa-spin"></i> 生成中...')
            .css('background', '#6c757d')
            .attr('title', '正在生成语音...');

        // 开始生成
        generateAudio(prompt, buttonId, $btn)
            .then(() => {
                console.log(`[${EXTENSION_NAME}] Audio generation completed for button: ${buttonId}`);
            })
            .catch((error) => {
                console.error(`[${EXTENSION_NAME}] Audio generation failed for button ${buttonId}:`, error);
                toastr.error(`语音生成失败: ${error.message}`);
            })
            .finally(() => {
                // 恢复按钮状态
                $btn.prop('disabled', false)
                    .html('<i class="fa-solid fa-volume-high"></i> 生成语音')
                    .css('background', '#28a745')
                    .attr('title', '点击生成语音');
            });
    });

    // 将按钮添加到消息元素
    $messageElement.append($button);

    console.log(`[${EXTENSION_NAME}] Generate button added successfully: ${buttonId}`);
}

// --- Event Listeners and Core Logic ---

/**
 * @function setupEventListeners
 * @description 设置插件的各种事件监听器。
 */
function setupEventListeners() {
    console.log(`[${EXTENSION_NAME}] Setting up event listeners...`);

    // 主按钮点击事件
    $(document).on('click', '#comfyui-generator-button', function() {
        console.log(`[${EXTENSION_NAME}] Generator button clicked`);

        if (!extension_settings[EXTENSION_NAME]?.enabled) {
            toastr.warning('ComfyUI语音助手当前已禁用');
            return;
        }

        // 加载当前设置到输入框
        const settings = extension_settings[EXTENSION_NAME];
        $('#comfyui-url-input').val(settings.comfyui_url || DEFAULT_SETTINGS.comfyui_url);
        $('#comfyui-placeholder-input').val(settings.prompt_placeholder || DEFAULT_SETTINGS.prompt_placeholder);
        $('#comfyui-custom-tags-input').val(settings.custom_tags || DEFAULT_SETTINGS.custom_tags);
        $('#comfyui-workflow-input').val(settings.workflow_json || DEFAULT_SETTINGS.workflow_json);

        const $popup = $('#comfyui-generator-popup');
        $popup.show();

        // 聚焦到第一个输入框
        setTimeout(() => {
            $('#comfyui-url-input').focus();
        }, 100);
    });

    // 保存设置按钮点击事件
    $(document).on('click', '#comfyui-save-settings-btn', function() {
        console.log(`[${EXTENSION_NAME}] Saving settings...`);

        const url = $('#comfyui-url-input').val().trim();
        const placeholder = $('#comfyui-placeholder-input').val().trim() || DEFAULT_SETTINGS.prompt_placeholder;
        const customTags = $('#comfyui-custom-tags-input').val().trim();
        const workflowJson = $('#comfyui-workflow-input').val().trim();

        if (!url) {
            toastr.error('请输入ComfyUI地址。');
            return;
        }

        if (workflowJson) {
            const validation = validateWorkflowJson(workflowJson);
            if (!validation.valid) {
                console.warn(`[${EXTENSION_NAME}] JSON validation failed:`, validation.error);

                // 使用自定义模态框替代confirm
                showCustomConfirm(`工作流JSON验证失败:\n\n${validation.error}\n\n是否强制保存设置？\n\n点击"确定"强制保存，点击"取消"返回修改。`,
                    () => { // 确认回调
                        console.log(`[${EXTENSION_NAME}] User confirmed force save`);
                        saveSettingsProceed(url, placeholder, customTags, workflowJson);
                        toastr.warning('已强制保存设置，跳过JSON验证。');
                    },
                    () => { // 取消回调
                        console.log(`[${EXTENSION_NAME}] User cancelled force save`);
                    }
                );
                return; // 等待用户确认
            } else {
                if (!workflowJson.includes(placeholder)) {
                    // 使用自定义模态框替代confirm
                    showCustomConfirm(`工作流中未找到占位符 "${placeholder}"。\n\n这可能导致生成时提示词无法正确替换。\n\n是否仍要保存设置？`,
                        () => { // 确认回调
                            saveSettingsProceed(url, placeholder, customTags, workflowJson);
                        }
                    );
                    return; // 等待用户确认
                } else {
                    console.log(`[${EXTENSION_NAME}] Placeholder "${placeholder}" found in workflow`);
                    const matches = workflowJson.match(new RegExp(placeholder.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'), 'g'));
                    const count = matches ? matches.length : 0;
                    console.log(`[${EXTENSION_NAME}] Placeholder appears ${count} times在工作流中，生图时将全部替换。`);
                    if (count > 1) {
                        toastr.info(`占位符 "${placeholder}" 在工作流中出现 ${count} 次，生成时将全部替换。`);
                    }
                }
            }
        } else {
            toastr.warning('未配置工作流JSON，请添加工作流后再测试生成功能。');
        }

        // 如果上述验证都通过，直接保存
        saveSettingsProceed(url, placeholder, customTags, workflowJson);
    });

    // 弹窗顶部关闭按钮
    $(document).on('click', '#comfyui-generator-popup-close', function() {
        $('#comfyui-generator-popup').hide();
    });

    // 测试连接按钮
    $(document).on('click', '#comfyui-test-connection-btn', testConnection);

    // 插件启用/禁用切换
    $(document).on('change', '#comfyui-generator-toggle', function() {
        const isEnabled = $(this).val() === 'enabled';
        console.log(`[${EXTENSION_NAME}] Plugin toggled: ${isEnabled}`);

        extension_settings[EXTENSION_NAME].enabled = isEnabled;
        saveSettingsDebounced();

        if (isEnabled) {
            toastr.success('ComfyUI语音助手已启用。');
            setTimeout(replaceAudioPrompts, 100);
        } else {
            toastr.warning('Comfyui语音助手已禁用。');
        }
    });

    // 监听消息事件，在消息接收、聊天改变、消息发送后替换提示词
    if (typeof eventSource !== 'undefined' && event_types) {
        // 消息接收事件
        eventSource.on(event_types.MESSAGE_RECEIVED, () => {
            console.log(`[${EXTENSION_NAME}] Message received, processing prompts...`);
            // 增加多次检查，因为消息可能需要一点时间才能完全渲染
            setTimeout(replaceAudioPrompts, 100);
            setTimeout(replaceAudioPrompts, 500);
            setTimeout(replaceAudioPrompts, 1000);
        });

        // 聊天改变事件
        eventSource.on(event_types.CHAT_CHANGED, () => {
            console.log(`[${EXTENSION_NAME}] Chat changed, processing prompts...`);
            setTimeout(replaceAudioPrompts, 100);
            setTimeout(replaceAudioPrompts, 500);
        });

        // 消息发送事件
        eventSource.on(event_types.MESSAGE_SENT, () => {
            console.log(`[${EXTENSION_NAME}] Message sent, processing prompts...`);
            setTimeout(replaceAudioPrompts, 100);
            setTimeout(replaceAudioPrompts, 500);
        });

        // 添加新的定时器，每秒检查一次未处理的消息
        setInterval(replaceAudioPrompts, 1000);
    }
}

/**
 * @function saveSettingsProceed
 * @description 实际执行保存设置的逻辑。
 * @param {string} url - ComfyUI URL。
 * @param {string} placeholder - 提示词占位符。
 * @param {string} customTags - 自定义提示词标签。
 * @param {string} workflowJson - 工作流JSON。
 */
function saveSettingsProceed(url, placeholder, customTags, workflowJson) {
    if (!extension_settings[EXTENSION_NAME]) {
        extension_settings[EXTENSION_NAME] = {};
    }

    extension_settings[EXTENSION_NAME].comfyui_url = url;
    extension_settings[EXTENSION_NAME].prompt_placeholder = placeholder;
    extension_settings[EXTENSION_NAME].custom_tags = customTags;
    extension_settings[EXTENSION_NAME].workflow_json = workflowJson;
    extension_settings[EXTENSION_NAME].output_type = 'audio';

    console.log(`[${EXTENSION_NAME}] Settings before save:`, extension_settings[EXTENSION_NAME]);

    saveSettingsDebounced();

    setTimeout(() => {
        console.log(`[${EXTENSION_NAME}] Settings after save:`, extension_settings[EXTENSION_NAME]);
        toastr.success('设置已保存并持久化。');
    }, 100);

    $('#comfyui-generator-popup').hide();
    console.log(`[${EXTENSION_NAME}] Settings saved successfully`);
}

/**
 * @function replaceAudioPrompts
 * @description 替换消息中的video###块为生成语音按钮。
 */
function replaceAudioPrompts() {
    if (!extension_settings[EXTENSION_NAME]?.enabled) {
        return;
    }

    // 记录处理开始
    console.log(`[${EXTENSION_NAME}] Starting to process messages for prompts...`);

    $('.mes').each(function() {
        const $message = $(this);
        const $mesText = $message.find('.mes_text');
        
        // 如果找不到消息文本元素，跳过
        if ($mesText.length === 0) {
            return;
        }

        const messageText = $mesText.html();

        // 检查是否已经处理过，或者没有文本内容
        if (!messageText || $mesText.hasClass('comfyui-processed')) {
            return;
        }

        // 记录找到新的未处理消息
        console.log(`[${EXTENSION_NAME}] Found unprocessed message:`, messageText.substring(0, 50) + '...');

        let hasMatch = false;
        let updatedText = messageText;

        // 处理音频生成标记
        updatedText = updatedText.replace(AUDIO_PROMPT_REGEX, function(match, prompt) {
            hasMatch = true;
            const trimmedPrompt = prompt.trim();
            const buttonId = `comfyui-btn-${Date.now()}-${Math.random().toString(36).substr(2, 9)}`;
            
            // 标记为音频生成按钮
            extension_settings[EXTENSION_NAME].output_type = 'audio';

            return `<button class="comfyui-generate-btn" data-prompt="${trimmedPrompt}" data-id="${buttonId}" id="${buttonId}" data-type="audio" title="点击生成语音" style="
                        margin: 5px 0;
                        padding: 8px 12px;
                        background: #6f42c1;
                        color: white;
                        border: none;
                        border-radius: 4px;
                        cursor: pointer;
                        font-size: 12px;
                        display: inline-flex;
                        align-items: center;
                        gap: 5px;
                    ">
                        <i class="fa-solid fa-volume-high"></i> 生成语音
                    </button>`;
        });

        if (hasMatch) {
            console.log(`[${EXTENSION_NAME}] Found matches in message, updating content...`);
            $mesText.html(updatedText);
            $mesText.addClass('comfyui-processed'); // 标记为已处理
            console.log(`[${EXTENSION_NAME}] Message updated and marked as processed`);
        }
    });

    // 在处理完所有消息后，重新检查是否有未处理的最新消息
    const $lastMessage = $('.mes').last();
    if ($lastMessage.length > 0 && !$lastMessage.find('.mes_text').hasClass('comfyui-processed')) {
        console.log(`[${EXTENSION_NAME}] Found unprocessed last message, scheduling another check...`);
        setTimeout(replaceAudioPrompts, 500);
    }

    // 重新绑定点击事件，确保新添加的按钮也能响应
    // 使用事件委托，只绑定一次到document，效率更高
    $(document).off('click', '.comfyui-generate-btn').on('click', '.comfyui-generate-btn', function() {
        const $btn = $(this);
        const prompt = $btn.data('prompt');
        const buttonId = $btn.data('id');
        const type = 'audio';
        
        // 设置全局输出类型
        extension_settings[EXTENSION_NAME].output_type = type;
        
        // 保存当前按钮的引用，供音频生成回调使用
        window.$currentGenerateButton = $btn;
        
        // 调用生成函数
        generateAudio(prompt, buttonId, $btn);
    });
}/**
 * @function testConnection
 * @description 测试与ComfyUI服务器的连接。
 */
async function testConnection() {
    const url = $('#comfyui-url-input').val();
    if (!url) {
        toastr.error('请输入ComfyUI地址。');
        return;
    }

    const $btn = $('#comfyui-test-connection-btn');
    const originalText = $btn.text();
    $btn.text('测试中...').prop('disabled', true);

    try {
        console.log(`[${EXTENSION_NAME}] Testing connection to: ${url}`);

        // 使用 fetch API 进行连接测试，由于跨域限制，通常只能判断是否能访问到服务器
        const response = await fetch(`${url}/system_stats`, {
            method: 'GET',
            mode: 'no-cors' // 允许跨域请求，但无法读取响应内容
        });

        console.log(`[${EXTENSION_NAME}] Connection test completed (no-cors mode)`);
        toastr.success('ComfyUI连接测试完成 (无法验证详细状态，但连接正常)。');

    } catch (error) {
        console.error(`[${EXTENSION_NAME}] Connection test failed:`, error);

        const errorHtml = `
            <div style="text-align: left;">
                <strong>连接失败</strong><br><br>
                <strong>可能的解决方案：</strong><br>
                1. 确保ComfyUI正在运行。<br>
                2. 检查ComfyUI地址是否正确（例如：` + (url.startsWith('http') ? url : 'http://' + url) + `）。<br>
                3. 确认云服务器端口已开放（例如：8188）。<br>
                4. 检查防火墙设置是否阻止了连接。<br>
                5. 如果是云服务器，确保ComfyUI配置了公网访问。
            </div>
        `;

        toastr.error(errorHtml, 'ComfyUI连接失败', {
            timeOut: 10000,
            allowHtml: true
        });
    } finally {
        $btn.text(originalText).prop('disabled', false);
    }
}

/**
 * @function onAudioGenerated
 * @description 处理生成的音频文件
 * @param {Array} audioFiles - 生成的音频文件信息数组
 */
async function onAudioGenerated(audioFiles) {
    if (!audioFiles || audioFiles.length === 0) {
        throw new Error('没有生成音频文件');
    }

    console.log(`[${EXTENSION_NAME}] Starting audio generation process...`);
    const audioFile = audioFiles[0]; // 获取第一个音频文件
    const settings = extension_settings[EXTENSION_NAME];
    
    console.log(`[${EXTENSION_NAME}] Processing audio file:`, audioFile);
    
    // 构建音频URL - 根据不同的文件信息格式处理
    let audioUrl;
    const filename = audioFile.filename || audioFile.path || audioFile;
    const subfolder = audioFile.subfolder || '';
    const type = audioFile.type || 'output';
    
    // 处理相对路径或绝对路径
    let baseUrl = settings.comfyui_url;
    if (baseUrl.endsWith('/')) {
        baseUrl = baseUrl.slice(0, -1); // 移除末尾的斜杠
    }

    // 构建URL参数
    const params = new URLSearchParams();
    params.append('filename', filename);
    if (subfolder) {
        params.append('subfolder', subfolder);
    }
    params.append('type', type);
    params.append('t', Date.now().toString()); // 添加时间戳避免缓存

    // 确保没有多余的斜杠
    audioUrl = `${baseUrl}/view?${params.toString()}`;
    
    console.log(`[${EXTENSION_NAME}] Audio URL:`, audioUrl);
    
    try {
        console.log(`[${EXTENSION_NAME}] Attempting to handle audio with URL:`, audioUrl);

        // 检查当前生成按钮旁是否已存在音频播放器
        if (window.$currentGenerateButton) {
            const existingPlayer = window.$currentGenerateButton.next('.comfyui-audio-player');
            if (existingPlayer.length > 0) {
                console.log(`[${EXTENSION_NAME}] Removing existing audio player`);
                existingPlayer.remove();
            }
        }

        // 尝试预先检查音频文件是否存在
        try {
            const checkResponse = await fetch(audioUrl, {
                method: 'HEAD',
                mode: 'no-cors'
            });
            console.log(`[${EXTENSION_NAME}] Audio file check response:`, checkResponse);
        } catch (checkError) {
            console.warn(`[${EXTENSION_NAME}] Audio file check failed:`, checkError);
        }

        // 创建音频播放器UI
        const $audioPlayer = $(`
            <div class="comfyui-audio-player" style="
                margin: 10px 0;
                padding: 10px;
                border: 1px solid rgba(255,255,255,0.2);
                border-radius: 8px;
                background: rgba(0,0,0,0.1);
            ">
                <div style="display: flex; flex-direction: column; gap: 10px;">
                    <div style="display: flex; align-items: center; gap: 10px;">
                        <button class="audio-play-btn" style="
                            width: 40px;
                            height: 40px;
                            background: #6f42c1;
                            color: white;
                            border: none;
                            border-radius: 50%;
                            cursor: pointer;
                            display: flex;
                            align-items: center;
                            justify-content: center;
                        ">
                            <i class="fa-solid fa-play"></i>
                        </button>
                        <div style="flex-grow: 1; color: #fff; font-size: 12px;">
                            音频已生成: ${filename}
                            <div style="margin-top: 5px;">
                                <div class="audio-progress" style="
                                    width: 100%;
                                    height: 4px;
                                    background: rgba(255,255,255,0.1);
                                    border-radius: 2px;
                                    cursor: pointer;
                                    position: relative;
                                ">
                                    <div class="progress-bar" style="
                                        width: 0%;
                                        height: 100%;
                                        background: #6f42c1;
                                        border-radius: 2px;
                                        position: absolute;
                                        top: 0;
                                        left: 0;
                                    "></div>
                                </div>
                                <div class="time-display" style="
                                    color: #aaa;
                                    font-size: 10px;
                                    margin-top: 5px;
                                ">0:00 / 0:00</div>
                            </div>
                        </div>
                    </div>
                    
                    <div style="display: flex; gap: 5px;">
                        <button class="audio-browser-btn" style="
                            flex: 1;
                            padding: 8px;
                            background: #28a745;
                            color: white;
                            border: none;
                            border-radius: 4px;
                            cursor: pointer;
                            font-size: 12px;
                        ">
                            <i class="fa-solid fa-external-link"></i> 在新窗口打开
                        </button>
                        
                        <button class="audio-download-btn" style="
                            flex: 1;
                            padding: 8px;
                            background: #007bff;
                            color: white;
                            border: none;
                            border-radius: 4px;
                            cursor: pointer;
                            font-size: 12px;
                        ">
                            <i class="fa-solid fa-download"></i> 下载音频
                        </button>
                    </div>
                </div>
            </div>
        `);

        // 创建隐藏的音频元素
        const audioElement = new Audio();
        audioElement.src = audioUrl;
        audioElement.preload = 'auto';
        
        // 播放/暂停按钮事件
        const $playBtn = $audioPlayer.find('.audio-play-btn');
        const $progress = $audioPlayer.find('.audio-progress');
        const $progressBar = $audioPlayer.find('.progress-bar');
        const $timeDisplay = $audioPlayer.find('.time-display');
        
        // 更新进度条和时间显示
        audioElement.addEventListener('timeupdate', function() {
            const currentTime = audioElement.currentTime;
            const duration = audioElement.duration;
            const progress = (currentTime / duration) * 100;
            $progressBar.css('width', progress + '%');
            
            // 格式化时间显示
            const formatTime = (time) => {
                const minutes = Math.floor(time / 60);
                const seconds = Math.floor(time % 60);
                return `${minutes}:${seconds.toString().padStart(2, '0')}`;
            };
            
            $timeDisplay.text(`${formatTime(currentTime)} / ${formatTime(duration)}`);
        });
        
        // 点击进度条跳转
        $progress.on('click', function(e) {
            const rect = this.getBoundingClientRect();
            const clickPos = (e.clientX - rect.left) / rect.width;
            audioElement.currentTime = clickPos * audioElement.duration;
        });
        
        $playBtn.on('click', function() {
            if (audioElement.paused) {
                audioElement.play().catch(error => {
                    console.error(`[${EXTENSION_NAME}] Error playing audio:`, error);
                    toastr.error('播放失败，请尝试在新窗口中打开');
                    window.open(audioUrl, '_blank');
                });
                $(this).html('<i class="fa-solid fa-pause"></i>');
            } else {
                audioElement.pause();
                $(this).html('<i class="fa-solid fa-play"></i>');
            }
        });

        // 音频播放结束时重置按钮
        audioElement.addEventListener('ended', function() {
            $playBtn.html('<i class="fa-solid fa-play"></i>');
            $progressBar.css('width', '0%');
        });

        // 在新窗口打开
        $audioPlayer.find('.audio-browser-btn').on('click', function() {
            window.open(audioUrl, '_blank');
        });

        // 下载按钮
        $audioPlayer.find('.audio-download-btn').on('click', function() {
            // 创建一个临时的下载链接
            const a = document.createElement('a');
            a.href = audioUrl;
            a.download = filename; // 使用原始文件名
            document.body.appendChild(a);
            a.click();
            document.body.removeChild(a);
        });

        // 将音频播放器添加到当前生成按钮后面
        if (window.$currentGenerateButton) {
            const $btn = window.$currentGenerateButton;
            
            // 恢复按钮状态
            $btn.prop('disabled', false)
                .html('<i class="fa-solid fa-volume-high"></i> 生成语音')
                .attr('title', '点击生成语音');

            $btn.after($audioPlayer);
            toastr.success('语音生成成功！点击按钮尝试播放或在浏览器中打开。');
        } else {
            console.error(`[${EXTENSION_NAME}] No target button found for audio player`);
            toastr.error('无法找到目标位置显示音频播放器');
        }
        
    } catch (error) {
        console.error(`[${EXTENSION_NAME}] Error handling audio:`, error);
        toastr.error('语音处理失败: ' + error.message);
        
        // 错误时也要恢复按钮状态
        if (window.$currentGenerateButton) {
            const $btn = window.$currentGenerateButton;
            const prompt = $btn.data('prompt');
            const displayPrompt = prompt.length > 30 ? prompt.substring(0, 30) + '...' : prompt;
            $btn.prop('disabled', false)
                .html(`<i class="fa-solid fa-volume-high"></i> 生成语音: ${displayPrompt}`);
        }
    }
}

/**
 * @function generateAudio
 * @description 发送请求到ComfyUI生成语音。
 * @param {string} prompt - 原始提示词。
 * @param {string} buttonId - 触发生成操作的按钮ID。
 * @param {jQuery} $button - 触发生成操作的jQuery对象。
 */
async function generateAudio(prompt, buttonId, $button) {
    console.log(`[${EXTENSION_NAME}] Generating audio for prompt: ${prompt}`);

    const settings = extension_settings[EXTENSION_NAME];

    if (!settings.comfyui_url || !settings.workflow_json) {
        toastr.error('请先在设置中配置ComfyUI地址和工作流。');
        $button.prop('disabled', false).html($button.data('original-html'));
        return;
    }

    // 处理自定义标签：简单地添加到原始提示词前面
    let finalPrompt = prompt;
    if (settings.custom_tags && settings.custom_tags.trim()) {
        const customTags = settings.custom_tags.trim();
        finalPrompt = `${customTags}, ${prompt}`;
        console.log(`[${EXTENSION_NAME}] Added custom tags. Final prompt: ${finalPrompt}`);
    }

    const originalButtonHtml = $button.html(); // 保存原始HTML以便恢复
    $button.data('original-html', originalButtonHtml); // 存储原始HTML
    $button.html('<i class="fa-solid fa-spinner fa-spin"></i> 生成中...').prop('disabled', true);

    try {
        let workflowJson = settings.workflow_json.trim();

        if (workflowJson.charCodeAt(0) === 0xFEFF) {
            workflowJson = workflowJson.slice(1); // 移除BOM
        }

        if (!workflowJson) {
            throw new Error('工作流JSON为空，请先配置工作流。');
        }

        console.log(`[${EXTENSION_NAME}] Original workflow JSON length: ${workflowJson.length}`);

        let workflow;
        try {
            workflow = JSON.parse(workflowJson);
        } catch (parseError) {
            console.error(`[${EXTENSION_NAME}] JSON parse error:`, parseError);
            throw new Error(`工作流JSON格式错误: ${parseError.message}。请检查您的工作流JSON。`);
        }

        if (!workflow || typeof workflow !== 'object') {
            throw new Error('工作流JSON必须是一个有效的对象。');
        }

        console.log(`[${EXTENSION_NAME}] Workflow parsed successfully, keys:`, Object.keys(workflow));

        const placeholder = settings.prompt_placeholder || DEFAULT_SETTINGS.prompt_placeholder;
        console.log(`[${EXTENSION_NAME}] Using placeholder: "${placeholder}"`);
        console.log(`[${EXTENSION_NAME}] Final prompt to replace: "${finalPrompt}"`);

        // 每次都生成新的随机种子
        const randomSeed = Math.floor(Math.random() * 4294967296);
        console.log(`[${EXTENSION_NAME}] Generated new random seed: ${randomSeed}`);

        // 递归函数来安全替换对象中的占位符
        function replaceInObject(obj, placeholderToReplace, replacementValue) {
            if (typeof obj === 'string') {
                // 使用正则表达式进行全局替换
                return obj.replace(new RegExp(placeholderToReplace.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'), 'g'), replacementValue);
            } else if (Array.isArray(obj)) {
                return obj.map(item => replaceInObject(item, placeholderToReplace, replacementValue));
            } else if (obj && typeof obj === 'object') {
                const newObj = {};
                for (const [key, value] of Object.entries(obj)) {
                    newObj[key] = replaceInObject(value, placeholderToReplace, replacementValue);
                }
                return newObj;
            }
            return obj;
        }

        // 执行安全替换：使用包含自定义标签的最终提示词
        workflow = replaceInObject(workflow, placeholder, finalPrompt);
        workflow = replaceInObject(workflow, '%seed%', randomSeed.toString()); // 替换种子占位符

        console.log(`[${EXTENSION_NAME}] Safe replacement completed with seed: ${randomSeed}`);

        // 验证替换后的工作流
        try {
            const testSerialization = JSON.stringify(workflow);
            console.log(`[${EXTENSION_NAME}] Workflow validation successful, final length: ${testSerialization.length}`);
        } catch (serializeError) {
            console.error(`[${EXTENSION_NAME}] Error serializing workflow after replacement:`, serializeError);
            throw new Error('替换提示词后工作流序列化失败。请检查工作流JSON结构。');
        }

        // 生成客户端ID
        const clientId = generateClientId();

        // 设置WebSocket监听
        const ws = connectWebSocket(clientId,
            (error) => { // onError callback
                console.error(`[${EXTENSION_NAME}] WebSocket error during generation:`, error);
                $button.html(originalButtonHtml).prop('disabled', false); // 恢复按钮状态
                toastr.error('生成过程中发生错误: ' + error);
            }
        );

        if (!ws) {
            throw new Error('无法建立WebSocket连接。请检查ComfyUI是否正常运行。');
        }

        // 构建请求
        const requestBody = {
            prompt: workflow,
            client_id: clientId
        };

        console.log(`[${EXTENSION_NAME}] Sending request to ComfyUI with seed: ${randomSeed}...`);

        const response = await fetch(`${settings.comfyui_url}/prompt`, {
            method: 'POST',
            mode: 'no-cors', // 允许跨域请求
            headers: {
                'Content-Type': 'application/json',
                ...getRequestHeaders() // 添加CSRF token
            },
            body: JSON.stringify(requestBody)
        });

        console.log(`[${EXTENSION_NAME}] Prompt request sent successfully`);

        toastr.success('语音生成请求已发送，等待生成完成...');

    } catch (error) {
        console.error(`[${EXTENSION_NAME}] Generate audio failed:`, error);

        let errorMessage = '语音生成失败: ';
        if (error.message.includes('JSON') || error.message.includes('序列化')) {
            errorMessage += '工作流处理错误，可能是提示词包含特殊字符或JSON结构不正确。';
        } else if (error.message.includes('fetch') || error.message.includes('网络')) {
            errorMessage += '网络连接失败，请检查ComfyUI地址和网络设置。';
        } else if (error.message.includes('占位符')) {
            errorMessage += '占位符配置错误，请检查设置中的占位符是否与工作流JSON匹配。';
        } else if (error.message.includes('WebSocket')) {
            errorMessage += '无法建立实时连接，请检查ComfyUI是否正常运行。';
        } else {
            errorMessage += error.message;
        }

        toastr.error(errorMessage, '生成失败', {
            timeOut: 8000
        });

        $button.html(originalButtonHtml).prop('disabled', false); // 恢复按钮状态
    }
}

// --- Initialization ---

/**
 * @function initializePlugin
 * @description 插件初始化函数。
 */
const initializePlugin = async () => {
    console.log(`[${EXTENSION_NAME}] Running initialization...`);

    loadSettings();
    createUI();
    createPopup();
    setupEventListeners();

    setTimeout(() => {
        // 设置UI状态
        $('#comfyui-generator-toggle').val(extension_settings[EXTENSION_NAME]?.enabled ? 'enabled' : 'disabled');

        // 验证设置是否正确加载
        console.log(`[${EXTENSION_NAME}] Loaded settings on startup:`, extension_settings[EXTENSION_NAME]);

        if (extension_settings[EXTENSION_NAME]?.enabled) {
            replaceAudioPrompts();
        }
    }, 100);

    console.log(`[${EXTENSION_NAME}] Plugin initialized successfully`);
};

// 等待页面完全加载再初始化插件
jQuery(async () => {
    console.log(`[${EXTENSION_NAME}] Initializing plugin...`);
    if (document.readyState === 'loading') {
        document.addEventListener('DOMContentLoaded', initializePlugin);
    } else {
        initializePlugin();
    }
});
