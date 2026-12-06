export type MediaCapabilitySource = "static" | "discovered" | "user";

export type MediaProviderModel = {
  id: string;
  label: string;
  type: "text" | "image" | "video";
  capabilitySource?: MediaCapabilitySource;
  capabilitiesUnknown?: boolean;
  discoveryHint?: string;
  [key: string]: unknown;
};

export type MediaProvider = {
  fileName: string;
  id: string;
  label: string;
  icon?: string;
  version?: string;
  readme?: string;
  modelsUrl?: string;
  builtIn?: boolean;
  discovery?: boolean;
  discoveryNote?: string;
  discoveryNotice?: string;
  rules?: Record<string, unknown>[];
  models: MediaProviderModel[];
  revision: string;
  loadError?: string;
};
