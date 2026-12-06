import * as assets from "@/utils/assets";
import * as browser from "@/utils/browser";
import * as singleAgent from "@/utils/singleAgent";
import * as desktop from "@/utils/desktop";
import * as mediaGeneration from "@/utils/media/generation";
import * as mediaTasks from "@/utils/media/tasks";
import * as mediaBudget from "@/utils/media/budget";
import * as exportTasks from "@/utils/media/exportTasks";
import * as mediaProvider from "@/utils/media/provider";
import * as mediaBilling from "@/utils/media/billing";
import * as library from "@/utils/library";
import * as ffmpeg from "@/utils/ffmpeg";
import * as pluginInstall from "@/utils/plugins/install";
import conf, { bumpSettingsRevision, cleanNodeMenuSettings, removeLegacySettings } from "@/utils/conf";
import * as ai from "@/utils/ai";
import * as plugins from "@/utils/plugins/tools";
import * as nodePlugins from "@/utils/plugins/nodes";
import * as extPlugins from "@/utils/plugins/ext";
import * as agent from "@/agent";
import * as canvas from "@/agent/bridge/canvas";
import * as timeline from "@/agent/bridge/timeline";
import * as question from "@/agent/bridge/question";
import * as workspace from "@/utils/workspace";
import * as workspaceFile from "@/utils/workspace/files";
import * as workspaceDownload from "@/utils/workspace/download";
import * as chatImages from "@/utils/workspace/chatImages";
import * as skillFile from "@/utils/skills/files";
import * as mcpControl from "@/utils/mcp/control";
import * as mcpRuntime from "@/utils/mcp/runtime";
import * as mcpServers from "@/utils/mcp/servers";
import * as mcpDxt from "@/utils/mcp/dxt";
import * as teams from "@/utils/teams";
import * as a2aSettings from "@/agent/a2a/settings";
import * as personalization from "@/utils/personalization";
import * as network from "@/utils/network";

export default {
  assets,
  browser,
  singleAgent,
  desktop,
  mediaGeneration,
  mediaTasks,
  mediaBudget,
  exportTasks,
  mediaProvider,
  mediaBilling,
  library,
  ffmpeg,
  pluginInstall,
  conf,
  bumpSettingsRevision,
  cleanNodeMenuSettings,
  removeLegacySettings,
  ai,
  plugins,
  nodePlugins,
  extPlugins,
  agent,
  canvas,
  timeline,
  question,
  workspace,
  workspaceFile,
  workspaceDownload,
  chatImages,
  skillFile,
  mcpControl,
  mcpRuntime,
  mcpServers,
  mcpDxt,
  teams,
  a2aSettings,
  personalization,
  network,
};
