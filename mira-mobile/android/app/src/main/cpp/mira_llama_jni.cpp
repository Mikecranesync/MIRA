#include <jni.h>
#include <android/log.h>

#include "llama.h"
#include "ggml.h"

#include <algorithm>
#include <cstdint>
#include <cstring>
#include <mutex>
#include <string>
#include <vector>

#define LOG_TAG "MiraLlamaJNI"
#define LOGI(...) __android_log_print(ANDROID_LOG_INFO, LOG_TAG, __VA_ARGS__)
#define LOGE(...) __android_log_print(ANDROID_LOG_ERROR, LOG_TAG, __VA_ARGS__)

namespace {

struct MiraLlamaHandle {
    llama_model * model = nullptr;
    llama_context * ctx = nullptr;
    int32_t n_ctx = 2048;
    int32_t n_threads = 4;
};

std::once_flag g_backend_once;

void ensure_backend_init() {
    std::call_once(g_backend_once, []() {
        llama_backend_init();
    });
}

std::string jstring_to_std(JNIEnv * env, jstring jstr) {
    if (jstr == nullptr) {
        return {};
    }
    const char * utf = env->GetStringUTFChars(jstr, nullptr);
    if (utf == nullptr) {
        return {};
    }
    std::string out(utf);
    env->ReleaseStringUTFChars(jstr, utf);
    return out;
}

// Convert complete UTF-8 sequences in `pending` to UTF-16 `jchar`s so ART JNI
// never aborts on partial multi-byte pieces or 4-byte emoji sequences.
jstring drain_valid_utf8_to_jstring(JNIEnv * env, std::string & pending, bool flush_all) {
    if (pending.empty()) {
        return nullptr;
    }

    size_t i = 0;
    const size_t len = pending.size();
    std::vector<jchar> utf16;
    utf16.reserve(len);

    while (i < len) {
        const uint8_t b0 = static_cast<uint8_t>(pending[i]);
        uint32_t cp = 0;
        size_t seq_len = 0;

        if (b0 < 0x80u) {
            cp = b0;
            seq_len = 1;
        } else if ((b0 & 0xE0u) == 0xC0u) {
            seq_len = 2;
            if (i + seq_len > len) {
                if (!flush_all) break;
                cp = 0xFFFDu;
                seq_len = 1;
            } else {
                const uint8_t b1 = static_cast<uint8_t>(pending[i + 1]);
                if ((b1 & 0xC0u) == 0x80u) {
                    cp = ((b0 & 0x1Fu) << 6) | (b1 & 0x3Fu);
                    if (cp < 0x80u) cp = 0xFFFDu;
                } else {
                    cp = 0xFFFDu;
                    seq_len = 1;
                }
            }
        } else if ((b0 & 0xF0u) == 0xE0u) {
            seq_len = 3;
            if (i + seq_len > len) {
                if (!flush_all) break;
                cp = 0xFFFDu;
                seq_len = 1;
            } else {
                const uint8_t b1 = static_cast<uint8_t>(pending[i + 1]);
                const uint8_t b2 = static_cast<uint8_t>(pending[i + 2]);
                if ((b1 & 0xC0u) == 0x80u && (b2 & 0xC0u) == 0x80u) {
                    cp = ((b0 & 0x0Fu) << 12) | ((b1 & 0x3Fu) << 6) | (b2 & 0x3Fu);
                    if (cp < 0x800u || (cp >= 0xD800u && cp <= 0xDFFFu)) cp = 0xFFFDu;
                } else {
                    cp = 0xFFFDu;
                    seq_len = 1;
                }
            }
        } else if ((b0 & 0xF8u) == 0xF0u) {
            seq_len = 4;
            if (i + seq_len > len) {
                if (!flush_all) break;
                cp = 0xFFFDu;
                seq_len = 1;
            } else {
                const uint8_t b1 = static_cast<uint8_t>(pending[i + 1]);
                const uint8_t b2 = static_cast<uint8_t>(pending[i + 2]);
                const uint8_t b3 = static_cast<uint8_t>(pending[i + 3]);
                if ((b1 & 0xC0u) == 0x80u && (b2 & 0xC0u) == 0x80u && (b3 & 0xC0u) == 0x80u) {
                    cp = ((b0 & 0x07u) << 18) | ((b1 & 0x3Fu) << 12) | ((b2 & 0x3Fu) << 6) | (b3 & 0x3Fu);
                    if (cp < 0x10000u || cp > 0x10FFFFu) cp = 0xFFFDu;
                } else {
                    cp = 0xFFFDu;
                    seq_len = 1;
                }
            }
        } else {
            cp = 0xFFFDu;
            seq_len = 1;
        }

        if (cp <= 0xFFFFu) {
            utf16.push_back(static_cast<jchar>(cp));
        } else {
            const uint32_t v = cp - 0x10000u;
            utf16.push_back(static_cast<jchar>(0xD800u + (v >> 10)));
            utf16.push_back(static_cast<jchar>(0xDC00u + (v & 0x3FFu)));
        }
        i += seq_len;
    }

    pending.erase(0, i);
    if (utf16.empty()) {
        return nullptr;
    }
    return env->NewString(utf16.data(), static_cast<jsize>(utf16.size()));
}

std::string format_chatml_fallback(const std::vector<std::pair<std::string, std::string>> & messages) {
    std::string out;
    for (const auto & msg : messages) {
        out += "<|im_start|>";
        out += msg.first;
        out += "\n";
        out += msg.second;
        out += "<|im_end|>\n";
    }
    out += "<|im_start|>assistant\n";
    return out;
}

std::string format_prompt(
    const llama_model * model,
    const std::vector<std::pair<std::string, std::string>> & messages
) {
    std::vector<llama_chat_message> chat;
    chat.reserve(messages.size());
    size_t total_chars = 0;
    for (const auto & m : messages) {
        chat.push_back({ m.first.c_str(), m.second.c_str() });
        total_chars += m.first.size() + m.second.size() + 32;
    }

    const char * tmpl = llama_model_chat_template(model, nullptr);
    std::vector<char> buf(std::max<size_t>(total_chars * 2 + 256, 1024));

    int32_t res = llama_chat_apply_template(
        tmpl,
        chat.data(),
        chat.size(),
        true,
        buf.data(),
        static_cast<int32_t>(buf.size())
    );

    if (res > static_cast<int32_t>(buf.size())) {
        buf.resize(static_cast<size_t>(res) + 1);
        res = llama_chat_apply_template(
            tmpl,
            chat.data(),
            chat.size(),
            true,
            buf.data(),
            static_cast<int32_t>(buf.size())
        );
    }

    if (res > 0 && res <= static_cast<int32_t>(buf.size())) {
        return std::string(buf.data(), static_cast<size_t>(res));
    }

    // Fallback to built-in "chatml" if model template was missing or unsupported
    res = llama_chat_apply_template(
        "chatml",
        chat.data(),
        chat.size(),
        true,
        buf.data(),
        static_cast<int32_t>(buf.size())
    );
    if (res > static_cast<int32_t>(buf.size())) {
        buf.resize(static_cast<size_t>(res) + 1);
        res = llama_chat_apply_template(
            "chatml",
            chat.data(),
            chat.size(),
            true,
            buf.data(),
            static_cast<int32_t>(buf.size())
        );
    }
    if (res > 0 && res <= static_cast<int32_t>(buf.size())) {
        return std::string(buf.data(), static_cast<size_t>(res));
    }

    return format_chatml_fallback(messages);
}

bool emit_string(JNIEnv * env, jobject callback, jmethodID on_token_id, std::string & pending, bool flush_all) {
    jstring jtok = drain_valid_utf8_to_jstring(env, pending, flush_all);
    if (jtok == nullptr) {
        return true;
    }
    const jboolean keep_going = env->CallBooleanMethod(callback, on_token_id, jtok);
    env->DeleteLocalRef(jtok);
    if (env->ExceptionCheck()) {
        env->ExceptionClear();
        return false;
    }
    return keep_going == JNI_TRUE;
}

} // namespace

extern "C" {

JNIEXPORT jlong JNICALL
Java_com_factorylm_mira_LocalLLMPlugin_nativeLoadModel(
    JNIEnv * env,
    jobject /* thiz */,
    jstring jpath,
    jint n_ctx,
    jint n_threads,
    jint n_gpu_layers
) {
    ensure_backend_init();

    const std::string path = jstring_to_std(env, jpath);
    if (path.empty()) {
        LOGE("nativeLoadModel: empty model path");
        return 0;
    }

    llama_model_params mparams = llama_model_default_params();
    mparams.n_gpu_layers = static_cast<int32_t>(n_gpu_layers);
    mparams.load_mode = LLAMA_LOAD_MODE_MMAP;

    llama_model * model = llama_model_load_from_file(path.c_str(), mparams);
    if (model == nullptr) {
        LOGE("nativeLoadModel: failed to load %s", path.c_str());
        return 0;
    }

    const int32_t safe_ctx = std::max<int32_t>(256, static_cast<int32_t>(n_ctx));
    const int32_t safe_threads = std::clamp<int32_t>(static_cast<int32_t>(n_threads), 1, 8);

    llama_context_params cparams = llama_context_default_params();
    cparams.n_ctx = static_cast<uint32_t>(safe_ctx);
    cparams.n_batch = 128;
    cparams.n_ubatch = 128;
    cparams.n_threads = safe_threads;
    cparams.n_threads_batch = safe_threads;
    cparams.type_k = GGML_TYPE_Q8_0;
    cparams.type_v = GGML_TYPE_Q8_0;
    cparams.no_perf = true;

    llama_context * ctx = llama_init_from_model(model, cparams);
    if (ctx == nullptr) {
        LOGE("nativeLoadModel: failed to create llama_context");
        llama_model_free(model);
        return 0;
    }

    auto * handle = new MiraLlamaHandle();
    handle->model = model;
    handle->ctx = ctx;
    handle->n_ctx = static_cast<int32_t>(llama_n_ctx(ctx));
    handle->n_threads = safe_threads;

    LOGI("nativeLoadModel: loaded %s (n_ctx=%d, n_threads=%d)", path.c_str(), handle->n_ctx, safe_threads);
    return reinterpret_cast<jlong>(handle);
}

JNIEXPORT void JNICALL
Java_com_factorylm_mira_LocalLLMPlugin_nativeGenerate(
    JNIEnv * env,
    jobject /* thiz */,
    jlong handle_ptr,
    jstring jsystem_prompt,
    jobjectArray jroles,
    jobjectArray jcontents,
    jint max_tokens,
    jfloat temperature,
    jobject callback
) {
    if (handle_ptr == 0 || callback == nullptr) {
        return;
    }
    auto * handle = reinterpret_cast<MiraLlamaHandle *>(handle_ptr);
    if (handle->model == nullptr || handle->ctx == nullptr) {
        return;
    }

    jclass cb_cls = env->GetObjectClass(callback);
    if (cb_cls == nullptr) {
        return;
    }
    jmethodID on_token_id = env->GetMethodID(cb_cls, "onToken", "(Ljava/lang/String;)Z");
    env->DeleteLocalRef(cb_cls);
    if (on_token_id == nullptr) {
        if (env->ExceptionCheck()) env->ExceptionClear();
        return;
    }

    std::vector<std::pair<std::string, std::string>> messages;
    const std::string sys = jstring_to_std(env, jsystem_prompt);
    if (!sys.empty()) {
        messages.emplace_back("system", sys);
    }

    if (jroles != nullptr && jcontents != nullptr) {
        const jsize n_roles = env->GetArrayLength(jroles);
        const jsize n_contents = env->GetArrayLength(jcontents);
        const jsize count = std::min(n_roles, n_contents);
        for (jsize i = 0; i < count; ++i) {
            auto jrole = static_cast<jstring>(env->GetObjectArrayElement(jroles, i));
            auto jcontent = static_cast<jstring>(env->GetObjectArrayElement(jcontents, i));
            std::string role = jstring_to_std(env, jrole);
            std::string content = jstring_to_std(env, jcontent);
            if (jrole != nullptr) env->DeleteLocalRef(jrole);
            if (jcontent != nullptr) env->DeleteLocalRef(jcontent);
            if (!role.empty() && !content.empty()) {
                messages.emplace_back(std::move(role), std::move(content));
            }
        }
    }

    if (messages.empty()) {
        return;
    }

    const std::string formatted = format_prompt(handle->model, messages);
    const llama_vocab * vocab = llama_model_get_vocab(handle->model);
    if (vocab == nullptr) {
        return;
    }

    std::vector<llama_token> prompt_tokens(formatted.size() + 32);
    int32_t n_prompt = llama_tokenize(
        vocab,
        formatted.c_str(),
        static_cast<int32_t>(formatted.size()),
        prompt_tokens.data(),
        static_cast<int32_t>(prompt_tokens.size()),
        true,
        true
    );
    if (n_prompt < 0) {
        prompt_tokens.resize(static_cast<size_t>(-n_prompt));
        n_prompt = llama_tokenize(
            vocab,
            formatted.c_str(),
            static_cast<int32_t>(formatted.size()),
            prompt_tokens.data(),
            static_cast<int32_t>(prompt_tokens.size()),
            true,
            true
        );
    }
    if (n_prompt <= 0) {
        LOGE("nativeGenerate: tokenization failed (%d)", n_prompt);
        return;
    }
    prompt_tokens.resize(static_cast<size_t>(n_prompt));

    const int32_t ctx_limit = static_cast<int32_t>(llama_n_ctx(handle->ctx));
    const int32_t max_prompt_tokens = std::max<int32_t>(1, ctx_limit - 32);
    if (static_cast<int32_t>(prompt_tokens.size()) > max_prompt_tokens) {
        // Keep a short system prefix and the most recent tail so n_ctx is never exceeded.
        const size_t keep_head = std::min<size_t>(128, static_cast<size_t>(max_prompt_tokens / 4));
        const size_t keep_tail = static_cast<size_t>(max_prompt_tokens) - keep_head;
        std::vector<llama_token> truncated;
        truncated.reserve(static_cast<size_t>(max_prompt_tokens));
        truncated.insert(truncated.end(), prompt_tokens.begin(), prompt_tokens.begin() + keep_head);
        truncated.insert(truncated.end(), prompt_tokens.end() - keep_tail, prompt_tokens.end());
        prompt_tokens.swap(truncated);
    }

    const int32_t prompt_len = static_cast<int32_t>(prompt_tokens.size());
    const int32_t gen_budget = std::min<int32_t>(
        std::max<int32_t>(1, static_cast<int32_t>(max_tokens)),
        std::max<int32_t>(1, ctx_limit - prompt_len)
    );

    llama_memory_clear(llama_get_memory(handle->ctx), true);

    const int32_t batch_cap = std::max<int32_t>(1, static_cast<int32_t>(llama_n_batch(handle->ctx)));
    llama_batch batch = llama_batch_init(batch_cap, 0, 1);

    int32_t pos = 0;
    while (pos < prompt_len) {
        const int32_t chunk = std::min<int32_t>(batch_cap, prompt_len - pos);
        batch.n_tokens = chunk;
        for (int32_t i = 0; i < chunk; ++i) {
            batch.token[i] = prompt_tokens[static_cast<size_t>(pos + i)];
            batch.pos[i] = pos + i;
            batch.n_seq_id[i] = 1;
            batch.seq_id[i][0] = 0;
            batch.logits[i] = (pos + i == prompt_len - 1) ? 1 : 0;
        }
        if (llama_decode(handle->ctx, batch) != 0) {
            LOGE("nativeGenerate: prompt llama_decode failed at pos=%d", pos);
            llama_batch_free(batch);
            return;
        }
        pos += chunk;
    }

    auto sparams = llama_sampler_chain_default_params();
    sparams.no_perf = true;
    llama_sampler * smpl = llama_sampler_chain_init(sparams);
    if (temperature <= 0.0f) {
        llama_sampler_chain_add(smpl, llama_sampler_init_greedy());
    } else {
        llama_sampler_chain_add(smpl, llama_sampler_init_top_k(40));
        llama_sampler_chain_add(smpl, llama_sampler_init_top_p(0.95f, 1));
        llama_sampler_chain_add(smpl, llama_sampler_init_temp(temperature));
        llama_sampler_chain_add(smpl, llama_sampler_init_dist(LLAMA_DEFAULT_SEED));
    }

    std::string pending_utf8;
    char piece_buf[256];
    bool cancelled = false;

    for (int32_t step = 0; step < gen_budget; ++step) {
        const llama_token next_tok = llama_sampler_sample(smpl, handle->ctx, -1);
        if (llama_vocab_is_eog(vocab, next_tok)) {
            break;
        }

        const int32_t piece_len = llama_token_to_piece(
            vocab,
            next_tok,
            piece_buf,
            static_cast<int32_t>(sizeof(piece_buf)),
            0,
            false
        );
        if (piece_len > 0) {
            pending_utf8.append(piece_buf, static_cast<size_t>(piece_len));
        } else if (piece_len < 0) {
            std::vector<char> large(static_cast<size_t>(-piece_len));
            const int32_t actual = llama_token_to_piece(
                vocab,
                next_tok,
                large.data(),
                static_cast<int32_t>(large.size()),
                0,
                false
            );
            if (actual > 0) {
                pending_utf8.append(large.data(), static_cast<size_t>(actual));
            }
        }

        if (!emit_string(env, callback, on_token_id, pending_utf8, false)) {
            cancelled = true;
            break;
        }

        if (pos >= ctx_limit - 1) {
            break;
        }

        batch.n_tokens = 1;
        batch.token[0] = next_tok;
        batch.pos[0] = pos;
        batch.n_seq_id[0] = 1;
        batch.seq_id[0][0] = 0;
        batch.logits[0] = 1;
        ++pos;

        if (llama_decode(handle->ctx, batch) != 0) {
            LOGE("nativeGenerate: decode failed at step=%d", step);
            break;
        }
    }

    if (!cancelled && !pending_utf8.empty()) {
        emit_string(env, callback, on_token_id, pending_utf8, true);
    }

    llama_sampler_free(smpl);
    llama_batch_free(batch);
}

JNIEXPORT void JNICALL
Java_com_factorylm_mira_LocalLLMPlugin_nativeUnloadModel(
    JNIEnv * /* env */,
    jobject /* thiz */,
    jlong handle_ptr
) {
    if (handle_ptr == 0) {
        return;
    }
    auto * handle = reinterpret_cast<MiraLlamaHandle *>(handle_ptr);
    if (handle->ctx != nullptr) {
        llama_free(handle->ctx);
        handle->ctx = nullptr;
    }
    if (handle->model != nullptr) {
        llama_model_free(handle->model);
        handle->model = nullptr;
    }
    delete handle;
    LOGI("nativeUnloadModel: freed model and context");
}

} // extern "C"
