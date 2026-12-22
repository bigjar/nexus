//! Standalone plugin ID, manifest, marketplace, and local store types (zero codex-plugin / codex-core-plugins deps).
use crate::path::{AbsolutePathBuf, PathUri};
use crate::protocol::protocol::Product;
use anyhow::{Result, ensure};
use serde::{Deserialize, Serialize};
use std::path::{Path, PathBuf};

pub fn validate_plugin_segment(value: &str, label: &str) -> std::result::Result<(), String> {
    if value.is_empty() || value.len() > 128 {
        return Err(format!("{label} must be 1..=128 characters"));
    }
    if !value
        .chars()
        .all(|c| c.is_ascii_alphanumeric() || matches!(c, '-' | '_' | '.'))
    {
        return Err(format!("{label} contains invalid characters: {value}"));
    }
    if value.starts_with('.') || value.contains("..") {
        return Err(format!("{label} cannot start with '.' or contain '..'"));
    }
    Ok(())
}

#[derive(Clone, Debug, PartialEq, Eq, Hash, Serialize, Deserialize)]
pub struct PluginId {
    pub plugin_name: String,
    pub marketplace_name: String,
}

impl PluginId {
    pub fn parse(raw: &str) -> Result<Self> {
        let (plugin, market) = raw
            .split_once('@')
            .ok_or_else(|| anyhow::anyhow!("插件标识缺少 @marketplace 后缀：{raw}"))?;
        validate_plugin_segment(plugin, "plugin name").map_err(anyhow::Error::msg)?;
        validate_plugin_segment(market, "marketplace name").map_err(anyhow::Error::msg)?;
        Ok(Self {
            plugin_name: plugin.to_owned(),
            marketplace_name: market.to_owned(),
        })
    }

    pub fn as_key(&self) -> String {
        format!("{}@{}", self.plugin_name, self.marketplace_name)
    }
}

impl std::fmt::Display for PluginId {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        write!(f, "{}@{}", self.plugin_name, self.marketplace_name)
    }
}

#[derive(Clone, Debug, Serialize, Deserialize)]
pub struct PluginHookSource {
    pub plugin_id: PluginId,
    pub plugin_root: AbsolutePathBuf,
    pub plugin_data_root: AbsolutePathBuf,
    pub source_path: AbsolutePathBuf,
    pub source_relative_path: String,
    pub hooks: crate::hooks::HookEventsToml,
}

pub mod manifest {
    use super::*;

    #[derive(Clone, Debug, Default, Serialize, Deserialize)]
    pub struct PluginInterface {
        #[serde(rename = "displayName", default)]
        pub display_name: Option<String>,
    }

    fn string_or_null<'de, D>(deserializer: D) -> std::result::Result<String, D::Error>
    where
        D: serde::Deserializer<'de>,
    {
        Ok(Option::<String>::deserialize(deserializer)?.unwrap_or_default())
    }

    #[derive(Clone, Debug, Default, Serialize, Deserialize)]
    pub struct PluginManifest {
        pub name: String,
        #[serde(default, deserialize_with = "string_or_null")]
        pub version: String,
        #[serde(default, deserialize_with = "string_or_null")]
        pub description: String,
        #[serde(default)]
        pub interface: Option<PluginInterface>,
    }

    impl PluginManifest {
        pub fn display_name(&self) -> String {
            self.interface
                .as_ref()
                .and_then(|i| i.display_name.clone())
                .filter(|s| !s.trim().is_empty())
                .unwrap_or_else(|| self.name.clone())
        }
    }

    pub fn parse_plugin_manifest_uri(
        _root: &PathUri,
        _manifest_uri: &PathUri,
        raw_json: &str,
    ) -> Result<PluginManifest> {
        let parsed: PluginManifest = serde_json::from_str(raw_json)?;
        validate_plugin_segment(&parsed.name, "plugin name").map_err(anyhow::Error::msg)?;
        Ok(parsed)
    }
}

pub mod marketplace {
    use super::*;

    #[derive(Clone, Copy, Debug, Default, PartialEq, Eq, Serialize, Deserialize)]
    #[serde(rename_all = "SCREAMING_SNAKE_CASE")]
    pub enum MarketplacePluginInstallPolicy {
        #[default]
        Available,
        InstalledByDefault,
        NotAvailable,
    }

    #[derive(Clone, Copy, Debug, Default, PartialEq, Eq, Serialize, Deserialize)]
    #[serde(rename_all = "SCREAMING_SNAKE_CASE")]
    pub enum MarketplacePluginAuthPolicy {
        #[default]
        OnUse,
        OnInstall,
    }

    #[derive(Clone, Debug, Default, Serialize, Deserialize)]
    pub struct MarketplacePluginPolicy {
        #[serde(default)]
        pub installation: MarketplacePluginInstallPolicy,
        #[serde(default)]
        pub authentication: MarketplacePluginAuthPolicy,
        #[serde(default)]
        pub products: Option<Vec<Product>>,
    }

    #[derive(Clone, Debug)]
    pub enum MarketplacePluginSource {
        Local {
            path: AbsolutePathBuf,
        },
        Git {
            url: String,
            path: Option<String>,
            ref_name: Option<String>,
            sha: Option<String>,
        },
        Npm {
            package: String,
            version: Option<String>,
            registry: Option<String>,
        },
    }

    #[derive(Clone, Debug)]
    pub struct MarketplacePlugin {
        pub name: String,
        pub source: MarketplacePluginSource,
        pub policy: MarketplacePluginPolicy,
        pub category: Option<String>,
    }

    #[derive(Clone, Debug)]
    pub struct Marketplace {
        pub name: String,
        pub plugins: Vec<MarketplacePlugin>,
    }

    pub fn find_marketplace_manifest_path(root: &Path) -> Option<PathBuf> {
        for rel in [
            ".agents/plugins/marketplace.json",
            ".codex-plugin/marketplace.json",
            "marketplace.json",
        ] {
            let candidate = root.join(rel);
            if candidate.is_file() {
                return Some(candidate);
            }
        }
        None
    }

    pub fn load_marketplace(manifest_path: &Path) -> Result<Marketplace> {
        let raw = std::fs::read_to_string(manifest_path)?;
        let value: serde_json::Value = serde_json::from_str(&raw)?;
        let base_dir = manifest_path
            .parent()
            .and_then(|p| {
                // If inside .agents/plugins/ or .codex-plugin/, resolve relative plugin paths from repo root
                let s = p.to_string_lossy();
                if s.ends_with(".agents/plugins") {
                    p.parent().and_then(Path::parent)
                } else if s.ends_with(".codex-plugin") {
                    p.parent()
                } else {
                    Some(p)
                }
            })
            .unwrap_or_else(|| Path::new("."));
        let name = value["name"]
            .as_str()
            .filter(|s| !s.is_empty())
            .unwrap_or("marketplace")
            .to_owned();
        let mut plugins = Vec::new();
        for item in value["plugins"].as_array().into_iter().flatten() {
            let pname = item["name"]
                .as_str()
                .ok_or_else(|| anyhow::anyhow!("市场插件缺少 name"))?
                .to_owned();
            validate_plugin_segment(&pname, "plugin name").map_err(anyhow::Error::msg)?;
            let policy: MarketplacePluginPolicy = item
                .get("policy")
                .cloned()
                .map(serde_json::from_value)
                .transpose()?
                .unwrap_or_default();
            let category = item["category"].as_str().map(str::to_owned);
            let source = match &item["source"] {
                serde_json::Value::String(rel) => {
                    let resolved = base_dir.join(rel.trim_start_matches("./"));
                    let abs = if resolved.is_absolute() {
                        resolved
                    } else {
                        std::env::current_dir()?.join(resolved)
                    };
                    MarketplacePluginSource::Local {
                        path: AbsolutePathBuf::from_absolute_path(abs)?,
                    }
                }
                serde_json::Value::Object(obj) => {
                    if let Some(p) = obj.get("path").and_then(|v| v.as_str()) {
                        let resolved = base_dir.join(p.trim_start_matches("./"));
                        let abs = if resolved.is_absolute() {
                            resolved
                        } else {
                            std::env::current_dir()?.join(resolved)
                        };
                        MarketplacePluginSource::Local {
                            path: AbsolutePathBuf::from_absolute_path(abs)?,
                        }
                    } else if let Some(u) = obj.get("url").and_then(|v| v.as_str()) {
                        MarketplacePluginSource::Git {
                            url: u.to_owned(),
                            path: obj.get("path").and_then(|v| v.as_str()).map(str::to_owned),
                            ref_name: obj.get("ref").and_then(|v| v.as_str()).map(str::to_owned),
                            sha: obj.get("sha").and_then(|v| v.as_str()).map(str::to_owned),
                        }
                    } else if let Some(pkg) = obj.get("package").and_then(|v| v.as_str()) {
                        MarketplacePluginSource::Npm {
                            package: pkg.to_owned(),
                            version: obj
                                .get("version")
                                .and_then(|v| v.as_str())
                                .map(str::to_owned),
                            registry: obj
                                .get("registry")
                                .and_then(|v| v.as_str())
                                .map(str::to_owned),
                        }
                    } else {
                        anyhow::bail!("不支持的市场插件来源格式");
                    }
                }
                _ => anyhow::bail!("市场插件缺少 source"),
            };
            plugins.push(MarketplacePlugin {
                name: pname,
                source,
                policy,
                category,
            });
        }
        Ok(Marketplace { name, plugins })
    }

    pub fn find_installable_marketplace_plugin(
        manifest_path: &Path,
        plugin_name: &str,
        product: Option<Product>,
    ) -> Result<MarketplacePlugin> {
        let market = load_marketplace(manifest_path)?;
        let plugin = market
            .plugins
            .into_iter()
            .find(|p| p.name == plugin_name)
            .ok_or_else(|| anyhow::anyhow!("市场中未找到插件 {plugin_name}"))?;
        ensure!(
            plugin.policy.installation != MarketplacePluginInstallPolicy::NotAvailable,
            "插件 {plugin_name} 不可安装"
        );
        if let (Some(required), Some(allowed)) = (product, &plugin.policy.products) {
            ensure!(
                allowed.contains(&required),
                "插件 {plugin_name} 不支持当前产品"
            );
        }
        Ok(plugin)
    }
}

pub mod store {
    use super::*;

    #[derive(Clone, Debug)]
    pub struct PluginStore {
        home: PathBuf,
    }

    impl PluginStore {
        pub fn try_new(home: PathBuf) -> Result<Self> {
            Ok(Self { home })
        }

        pub fn active_plugin_root(&self, plugin_id: &PluginId) -> Option<AbsolutePathBuf> {
            let candidates = [
                self.home
                    .join("plugins")
                    .join("cache")
                    .join(&plugin_id.marketplace_name)
                    .join(&plugin_id.plugin_name),
                self.home
                    .join("plugins")
                    .join(&plugin_id.marketplace_name)
                    .join(&plugin_id.plugin_name),
            ];
            for dir in candidates {
                if !dir.is_dir() {
                    continue;
                }
                // Check direct plugin root or latest versioned subdirectory
                if dir.join(".codex-plugin/plugin.json").is_file() {
                    return AbsolutePathBuf::from_absolute_path(dir).ok();
                }
                if let Ok(entries) = std::fs::read_dir(&dir) {
                    let mut versions: Vec<PathBuf> = entries
                        .flatten()
                        .map(|e| e.path())
                        .filter(|p| p.is_dir() && p.join(".codex-plugin/plugin.json").is_file())
                        .collect();
                    versions.sort();
                    if let Some(latest) = versions.pop() {
                        return AbsolutePathBuf::from_absolute_path(latest).ok();
                    }
                }
            }
            None
        }

        pub fn active_plugin_version(&self, plugin_id: &PluginId) -> Option<String> {
            let root = self.active_plugin_root(plugin_id)?;
            root.file_name()
                .and_then(|s| s.to_str())
                .map(str::to_owned)
        }
    }
}
