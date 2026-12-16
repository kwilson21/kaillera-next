#ifndef KN_HOST_ENV_H
#define KN_HOST_ENV_H

#include <stdbool.h>
#include <stddef.h>
#include <string.h>

#define KN_RETRO_NUM_CORE_OPTION_VALUES_MAX 128
#define KN_MAX_VARS 96
#define KN_VAR_KEY_MAX 96
#define KN_VAR_VAL_MAX 128

typedef struct {
  const char *key;
  const char *value;
} kn_retro_variable_t;

typedef struct {
  const char *value;
  const char *label;
} kn_retro_core_option_value_t;

typedef struct {
  const char *key;
  const char *desc;
  const char *info;
  kn_retro_core_option_value_t values[KN_RETRO_NUM_CORE_OPTION_VALUES_MAX];
  const char *default_value;
} kn_retro_core_option_definition_t;

typedef struct {
  const char *key;
  const char *desc;
  const char *desc_categorized;
  const char *info;
  const char *info_categorized;
  const char *category_key;
  kn_retro_core_option_value_t values[KN_RETRO_NUM_CORE_OPTION_VALUES_MAX];
  const char *default_value;
} kn_retro_core_option_v2_definition_t;

typedef struct {
  const void *categories;
  const kn_retro_core_option_v2_definition_t *definitions;
} kn_retro_core_options_v2_t;

typedef struct {
  char key[KN_VAR_KEY_MAX];
  char val[KN_VAR_VAL_MAX];
} kn_host_var_entry_t;

static kn_host_var_entry_t s_kn_vars[KN_MAX_VARS];
static size_t s_kn_var_count = 0u;

static inline void kn_host_env_reset_vars(void) {
  memset(s_kn_vars, 0, sizeof(s_kn_vars));
  s_kn_var_count = 0u;
}

static inline void kn_host_env_store_var(const char *key, const char *val, size_t val_len) {
  if (key == NULL || key[0] == '\0' || val == NULL) return;
  size_t klen = strlen(key);
  if (klen >= KN_VAR_KEY_MAX) return;
  size_t copy_vlen = val_len < (KN_VAR_VAL_MAX - 1u) ? val_len : (KN_VAR_VAL_MAX - 1u);
  for (size_t i = 0u; i < s_kn_var_count; i += 1u) {
    if (strcmp(s_kn_vars[i].key, key) == 0) {
      memcpy(s_kn_vars[i].val, val, copy_vlen);
      s_kn_vars[i].val[copy_vlen] = '\0';
      return;
    }
  }
  if (s_kn_var_count >= KN_MAX_VARS) return;
  kn_host_var_entry_t *e = &s_kn_vars[s_kn_var_count++];
  memcpy(e->key, key, klen + 1u);
  memcpy(e->val, val, copy_vlen);
  e->val[copy_vlen] = '\0';
}

static inline void kn_host_env_store_v1_vars(const kn_retro_variable_t *vars) {
  if (vars == NULL) return;
  for (size_t i = 0u; vars[i].key != NULL; i += 1u) {
    if (vars[i].value == NULL) continue;
    const char *semi = strstr(vars[i].value, "; ");
    const char *start = semi != NULL ? semi + 2 : vars[i].value;
    const char *pipe = strchr(start, '|');
    size_t len = pipe != NULL ? (size_t)(pipe - start) : strlen(start);
    kn_host_env_store_var(vars[i].key, start, len);
  }
}

static inline void kn_host_env_store_defs_v1(const kn_retro_core_option_definition_t *defs) {
  if (defs == NULL) return;
  for (size_t i = 0u; defs[i].key != NULL; i += 1u) {
    const char *val = defs[i].default_value != NULL ? defs[i].default_value : defs[i].values[0].value;
    if (val != NULL) kn_host_env_store_var(defs[i].key, val, strlen(val));
  }
}

static inline void kn_host_env_store_defs_v2(const kn_retro_core_option_v2_definition_t *defs) {
  if (defs == NULL) return;
  for (size_t i = 0u; defs[i].key != NULL; i += 1u) {
    const char *val = defs[i].default_value != NULL ? defs[i].default_value : defs[i].values[0].value;
    if (val != NULL) kn_host_env_store_var(defs[i].key, val, strlen(val));
  }
}

static inline bool kn_host_env_match_key(const char *key, const char *pinned) {
  if (strcmp(key, pinned) == 0) return true;
  return strncmp(key, "mupen64plus-", 12) == 0 && strcmp(key + 12, pinned) == 0;
}

static inline int kn_host_clamp_res_factor(int factor) {
  if (factor < 1) return 1;
  if (factor > 4) return 4;
  return factor;
}

static inline const char *kn_host_env_lookup_var(
    const char *key, bool fb_rdram_copy, bool early_video, int res_factor) {
  int clamped = kn_host_clamp_res_factor(res_factor);
  if (kn_host_env_match_key(key, "EnableCopyColorToRDRAM")) return fb_rdram_copy ? "Async" : "Off";
  if (kn_host_env_match_key(key, "EnableCopyDepthToRDRAM")) return fb_rdram_copy ? "FromMem" : "Off";
  if (kn_host_env_match_key(key, "EnableCopyAuxiliaryToRDRAM")) return "False";
  if (kn_host_env_match_key(key, "EarlyVideoPresentation")) return early_video ? "True" : "False";
  if (kn_host_env_match_key(key, "EnableNativeResFactor") || kn_host_env_match_key(key, "NativeResFactor")) {
    static const char *const k_factors[] = {"1", "2", "3", "4"};
    return k_factors[clamped - 1];
  }
  if (kn_host_env_match_key(key, "43screensize")) {
    if (clamped >= 4) return "1280x960";
    if (clamped == 3) return "960x720";
    return "640x480";
  }

  static const struct {
    const char *sub;
    const char *val;
  } k_pinned[] = {
      {"cpucore", "pure_interpreter"},
      {"rdp-plugin", "gliden64"},
      {"rsp-plugin", "hle"},
      {"astick-sensitivity", "100"},
      {"astick-deadzone", "0"},
      {"r-cbutton", "C1"},
      {"l-cbutton", "C2"},
      {"d-cbutton", "C3"},
      {"u-cbutton", "C4"},
      {"alt-map", "False"},
      {"pak1", "memory"},
      {"pak2", "memory"},
      {"pak3", "memory"},
      {"pak4", "memory"},
      {"EnableNativeResTexrects", "Optimized"},
      {"EnableTexCoordBounds", "True"},
      {"CorrectTexrectCoords", "Force"},
  };
  for (size_t i = 0u; i < sizeof(k_pinned) / sizeof(k_pinned[0]); i += 1u) {
    if (kn_host_env_match_key(key, k_pinned[i].sub)) return k_pinned[i].val;
  }
  for (size_t i = 0u; i < s_kn_var_count; i += 1u) {
    if (strcmp(s_kn_vars[i].key, key) == 0) return s_kn_vars[i].val;
  }
  return NULL;
}

static inline bool kn_host_env_dispatch(
    unsigned cmd, void *data, bool fb_rdram_copy, bool early_video, int res_factor, bool *vars_dirty) {
  if (cmd == 52u) { /* RETRO_ENVIRONMENT_GET_CORE_OPTIONS_VERSION */
    if (data != NULL) *(unsigned *)data = 2u;
    return true;
  }
  if (cmd == 16u) { /* RETRO_ENVIRONMENT_SET_VARIABLES */
    if (data != NULL) kn_host_env_store_v1_vars((const kn_retro_variable_t *)data);
    return true;
  }
  if (cmd == 53u) { /* RETRO_ENVIRONMENT_SET_CORE_OPTIONS */
    if (data != NULL) kn_host_env_store_defs_v1((const kn_retro_core_option_definition_t *)data);
    return true;
  }
  if (cmd == 67u) { /* RETRO_ENVIRONMENT_SET_CORE_OPTIONS_V2 */
    if (data != NULL) {
      const kn_retro_core_options_v2_t *v2 = (const kn_retro_core_options_v2_t *)data;
      if (v2->definitions != NULL) kn_host_env_store_defs_v2(v2->definitions);
    }
    return true;
  }
  if (cmd == 17u) { /* RETRO_ENVIRONMENT_GET_VARIABLE_UPDATE */
    if (data != NULL && vars_dirty != NULL) {
      *(bool *)data = *vars_dirty;
      *vars_dirty = false;
    }
    return true;
  }
  if (cmd == 15u) { /* RETRO_ENVIRONMENT_GET_VARIABLE */
    if (data == NULL) return false;
    kn_retro_variable_t *var = (kn_retro_variable_t *)data;
    if (var->key == NULL) {
      var->value = NULL;
      return false;
    }
    var->value = kn_host_env_lookup_var(var->key, fb_rdram_copy, early_video, res_factor);
    return var->value != NULL;
  }
  return false;
}

#endif /* KN_HOST_ENV_H */
