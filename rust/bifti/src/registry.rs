#[cfg(feature = "download")]
mod download;

use serde::{Deserialize, Serialize};
use std::{collections::HashMap, ops::Deref};

/// Immutable archive of public BIfTI phantoms: maps each permanent
/// `<author>-<name>-<number>` collection name to its entry. Iteration order is
/// unspecified (backed by a `HashMap`).
/// https://github.com/mrx-org/bifti-phantoms/blob/main/bifti-registry-v1.schema.json
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[cfg_attr(feature = "schemars", derive(schemars::JsonSchema))]
#[serde(transparent)]
pub struct Registry(HashMap<String, Collection>);

impl Deref for Registry {
    type Target = HashMap<String, Collection>;
    fn deref(&self) -> &Self::Target {
        &self.0
    }
}

/// Living discovery list: maps a human-readable label to an immutable
/// [`Registry`] collection name. This is what a tool lists when asked to show
/// the available phantoms; look each value up in the [`Registry`] to reach the
/// [`Collection`]. Iteration order is unspecified (backed by a `HashMap`).
/// https://github.com/mrx-org/bifti-phantoms/blob/main/bifti-catalog.schema.json
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[cfg_attr(feature = "schemars", derive(schemars::JsonSchema))]
#[serde(transparent)]
pub struct Catalog(HashMap<String, String>);

impl Deref for Catalog {
    type Target = HashMap<String, String>;
    fn deref(&self) -> &Self::Target {
        &self.0
    }
}

/// A registered Zenodo record and the phantom files it contains.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[cfg_attr(feature = "schemars", derive(schemars::JsonSchema))]
pub struct Collection {
    pub description: String,
    #[serde(default)]
    pub keywords: Vec<String>,
    pub authors: Vec<Author>,
    /// SPDX license identifier (e.g. "CC-BY-4.0", "CC0-1.0")
    pub license: String,
    /// Immutable Zenodo version DOI (e.g. "10.5281/zenodo.1234568")
    pub doi: String,
    /// Phantom JSON filenames inside the Zenodo record, optionally organized
    /// into nested groups.
    pub phantoms: Vec<PhantomEntry>,
}

impl Collection {
    /// Every phantom filename in this collection, flattened depth-first out
    /// of any nested groups.
    pub fn phantom_files(&self) -> Vec<&str> {
        fn walk<'a>(entries: &'a [PhantomEntry], out: &mut Vec<&'a str>) {
            for entry in entries {
                match entry {
                    PhantomEntry::File(f) => out.push(f.as_str()),
                    PhantomEntry::Group(g) => walk(&g.phantoms, out),
                }
            }
        }
        let mut files = Vec::new();
        walk(&self.phantoms, &mut files);
        files
    }
}

/// Either a phantom JSON filename, or a named group nesting further phantom entries.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[cfg_attr(feature = "schemars", derive(schemars::JsonSchema))]
#[serde(untagged)]
pub enum PhantomEntry {
    File(String),
    Group(PhantomGroup),
}

/// A named, purely organizational grouping of phantom entries. Carries no
/// file of its own; `phantoms` may again mix filenames and further groups.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[cfg_attr(feature = "schemars", derive(schemars::JsonSchema))]
pub struct PhantomGroup {
    pub group: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub description: Option<String>,
    /// Filename (from within this group, at any depth) representative of the group.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub default: Option<String>,
    pub phantoms: Vec<PhantomEntry>,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[cfg_attr(feature = "schemars", derive(schemars::JsonSchema))]
pub struct Author {
    /// Conventionally "Family, Given".
    pub name: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub orcid: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub email: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub affiliation: Option<String>,
}
