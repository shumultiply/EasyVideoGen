<template>
  <div class="about">
    <div class="brand">
      <div class="brandMark"><img class="brandLogo" :src="logoUrl" alt="EasyVideoGen Logo" /></div>
      <div class="brandInfo">
        <h3>EasyVideoGen</h3>
        <div class="brandMeta">
          <span v-if="versionText">v{{ versionText }}</span>
        </div>
      </div>
    </div>

    <!-- ACT: 应用内更新必须在界面提供检查/下载/重启安装入口；只自动下载不安装等于永远不更新。 -->
    <section v-if="isDesktop" class="updateCard" aria-labelledby="aboutUpdateTitle">
      <div class="updateHeader">
        <h4 id="aboutUpdateTitle">应用更新</h4>
        <span v-if="versionText" class="updateVersion">当前版本 v{{ versionText }}</span>
      </div>

      <el-alert v-if="blockedReason" type="warning" :title="blockedReason" :closable="false" showIcon />
      <el-alert v-if="updateError" type="warning" :title="updateError" :closable="false" showIcon />
      <el-alert v-if="installFailure?.message && installFailure.message !== updateError" type="warning" :title="installFailure.message" :closable="false" showIcon />

      <p class="updateStatus" role="status">{{ updateStatusText }}</p>

      <div class="updateActions">
        <el-button v-if="showCheckButton" :loading="desktopUpdateAction === 'check'" :disabled="updateBusy" @click="checkForUpdate">检查更新</el-button>
        <el-button v-if="showDownloadButton" type="primary" :loading="desktopUpdateAction === 'download'" :disabled="updateBusy" @click="downloadUpdate">下载更新</el-button>
        <el-button v-if="showApplyButton" type="primary" :loading="desktopUpdateAction === 'apply'" :disabled="updateBusy" @click="applyUpdate">重启并安装</el-button>
        <el-link
          v-if="installFailure"
          type="primary"
          :href="installFailure?.downloadUrl"
          target="_blank"
          rel="noopener noreferrer">下载完整安装包</el-link>
      </div>
    </section>
  </div>
</template>

<script setup lang="ts">
import { computed } from "vue";
import { translate } from "@easyvideogen/i18n/vue";
import logoUrl from "@easyvideogen/assets/logo.png";
import { actualPlatform } from "@/lib/platform";
import { desktopUpdateAction, desktopUpdateError, desktopUpdateSnapshot, runDesktopUpdate } from "@/stores/desktopUpdate";

const isDesktop = actualPlatform.isDesktop;
const currentVersion = import.meta.env.appVersion as string | undefined;
const versionText = computed(() => desktopUpdateSnapshot.value?.version || currentVersion || "");
const updateBusy = computed(() => desktopUpdateAction.value !== null);
const installFailure = computed(() => desktopUpdateSnapshot.value?.installFailure);
const updateError = computed(() => desktopUpdateSnapshot.value?.canUpdate === false ? "" : desktopUpdateError.value);

// ACT: 不可更新（Windows 未配置更新签名公钥、当前构建缺少能力或渠道被关闭）必须显示服务端给出的原因，
// 不能让关于页静默显示为“无事发生”。
const blockedReason = computed(() => {
  const snapshot = desktopUpdateSnapshot.value;
  if (!snapshot || snapshot.canUpdate) return "";
  const reason = snapshot.error || translate("当前构建未配置可信更新渠道。");
  // 宿主给出的原因可能已经包含这句话，避免拼成「应用内自动更新不可用：…应用内自动更新不可用…」。
  return reason.includes("应用内自动更新不可用") ? reason : translate("应用内自动更新不可用：{0}", { 0: reason });
});

const updateStatusText = computed(() => {
  const snapshot = desktopUpdateSnapshot.value;
  if (!snapshot) return translate("正在读取更新状态…");
  if (snapshot.installFailure) return translate("上次更新未能完成，当前仍为 v{0}。", { 0: snapshot.version || versionText.value });
  if (snapshot.updating) {
    if (desktopUpdateAction.value === "check") return translate("正在检查更新…");
    if (desktopUpdateAction.value === "apply" || snapshot.updateProgress?.phase === "preparing") return translate("正在准备安装…");
    const progress = snapshot.updateProgress;
    if (progress?.total) return translate("正在下载更新（{0}%）", { 0: Math.min(100, Math.round(progress.received / progress.total * 100)) });
    return translate("正在下载更新…");
  }
  if (snapshot.channel === "dev") return translate("开发版不提供应用内更新。");
  if (snapshot.updateReady) return translate("更新 v{0} 已下载，重启客户端即可安装。", { 0: snapshot.latestVersion || snapshot.version });
  if (snapshot.updateAvailable) return translate("发现新版本 v{0}。", { 0: snapshot.latestVersion });
  if (snapshot.latestVersion) return translate("已是最新版本。");
  return translate("尚未检查更新。");
});

// ACT: 按钮严格按当前状态显示，避免“可检查”与“可安装”混在一起。
const showCheckButton = computed(() => {
  const snapshot = desktopUpdateSnapshot.value;
  return !snapshot || (snapshot.canUpdate && snapshot.channel !== "dev" && !snapshot.updating && !snapshot.updateReady
    && !snapshot.installFailure && !snapshot.updateAvailable);
});
const showDownloadButton = computed(() => {
  const snapshot = desktopUpdateSnapshot.value;
  return !!snapshot && snapshot.canUpdate && snapshot.channel !== "dev" && !snapshot.updating && !!snapshot.updateAvailable
    && !snapshot.updateReady && !snapshot.installFailure;
});
const showApplyButton = computed(() => {
  const snapshot = desktopUpdateSnapshot.value;
  return !!snapshot && snapshot.canUpdate && !snapshot.updating && !!snapshot.updateReady && !snapshot.installFailure;
});

function checkForUpdate() {
  void runDesktopUpdate("check").catch(() => {});
}
function downloadUpdate() {
  void runDesktopUpdate("download").catch(() => {});
}
function applyUpdate() {
  void runDesktopUpdate("apply").catch(() => {});
}
</script>

<style lang="scss" scoped>
.about {
  display: flex;
  flex-direction: column;
  gap: 12px;

  .brand {
    display: flex;
    align-items: center;
    gap: 14px;
    padding: 4px 0 12px;

    .brandMark {
      display: grid;
      place-items: center;
      flex-shrink: 0;
      width: 60px;
      height: 60px;
      border-radius: calc(var(--ui-radius) * 1.5);
      background: var(--el-fill-color-light);

      .brandLogo {
        width: 42px;
        height: 42px;
        object-fit: contain;
      }
    }

    .brandInfo {
      min-width: 0;

      h3 {
        margin: 0 0 8px;
        color: var(--el-text-color-primary);
        font-size: 20px;
        font-weight: 600;
      }

      .brandMeta {
        display: flex;
        align-items: center;
        flex-wrap: wrap;
        gap: 8px;
        color: var(--el-text-color-secondary);
        font-size: 12px;
      }
    }
  }

  .updateCard {
    display: flex;
    flex-direction: column;
    gap: 10px;
    padding: 14px;
    border: 1px solid var(--el-border-color-lighter);
    border-radius: calc(var(--ui-radius) * 1);
    background: var(--el-fill-color-lighter);

    .updateHeader {
      display: flex;
      align-items: baseline;
      justify-content: space-between;
      flex-wrap: wrap;
      gap: 8px;

      h4 {
        margin: 0;
        color: var(--el-text-color-primary);
        font-size: 14px;
        font-weight: 600;
      }

      .updateVersion {
        color: var(--el-text-color-secondary);
        font-size: 12px;
      }
    }

    .updateStatus {
      margin: 0;
      color: var(--el-text-color-regular);
      font-size: 13px;
      line-height: 1.6;
    }

    .updateActions {
      display: flex;
      align-items: center;
      flex-wrap: wrap;
      gap: 10px;
    }
  }

  .infoCard {
    min-width: 0;
    border-radius: calc(var(--ui-radius) * 1);

    :deep(.el-card__body) {
      padding: 14px;
    }

    &.repositoryCard {
      transition: border-color 0.2s;

      :deep(.el-card__body) {
        padding: 0;
      }
      &:hover {
        border-color: var(--el-border-color-darker);
      }

      .repositoryLink {
        display: flex;
        align-items: center;
        gap: 12px;
        padding: 14px;
        color: var(--el-text-color-primary);
        text-decoration: none;

        &:focus-visible {
          outline: 2px solid var(--el-color-primary);
          outline-offset: -2px;
          border-radius: calc(var(--ui-radius) * 1);
        }

        .repositoryIcon,
        .externalIcon {
          flex-shrink: 0;
        }
        .externalIcon {
          color: var(--el-text-color-secondary);
        }

        .repositoryInfo {
          display: flex;
          flex: 1;
          flex-direction: column;
          gap: 6px;
          min-width: 0;

          .repositoryTitle {
            font-size: 14px;
            font-weight: 600;
          }
        }
      }
    }
  }
}
</style>
