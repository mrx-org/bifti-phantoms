use crate::BiftiPhantom;
use regex::Regex;
use schemars::JsonSchema;
use serde::{Deserialize, Serialize};
use std::{
    collections::HashMap,
    hash::{BuildHasher, RandomState},
    io::{Read, Write},
    ops::Deref,
    path::{Path, PathBuf},
    sync::{
        LazyLock,
        atomic::{AtomicU64, Ordering},
    },
};

const REGISTRY_URL: &str =
    "https://raw.githubusercontent.com/mrx-org/bifti-phantoms/refs/heads/main/registry.json";
const CATALOG_URL: &str =
    "https://raw.githubusercontent.com/mrx-org/bifti-phantoms/refs/heads/main/catalog.json";
// A Zenodo version DOI ("10.5281/zenodo.<id>") embeds the record id
const ZENODO_FILE_URL: &str = "https://zenodo.org/api/records/{record_id}/files/{filename}/content";

static ZENODO_ID_REGEX: LazyLock<Regex> = LazyLock::new(|| Regex::new(r"zenodo\.(\d+)$").unwrap());

/// Immutable archive of public BIfTI phantoms: maps each permanent
/// `<author>-<name>-<number>` collection name to its entry. Iteration order is
/// unspecified (backed by a `HashMap`).
/// https://github.com/mrx-org/bifti-phantoms/blob/main/bifti-registry-v1.schema.json
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, JsonSchema)]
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
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, JsonSchema)]
#[serde(transparent)]
pub struct Catalog(HashMap<String, String>);

impl Deref for Catalog {
    type Target = HashMap<String, String>;
    fn deref(&self) -> &Self::Target {
        &self.0
    }
}

impl Catalog {
    /// Download the latest catalog.json from GitHub and return it parsed.
    #[cfg_attr(feature = "tracing", tracing::instrument(skip_all))]
    pub fn load() -> Result<Self, crate::Error> {
        let bytes = http_get(CATALOG_URL)?;
        Ok(serde_json::from_slice(&bytes)?)
    }
}

impl Registry {
    /// Download the latest registry.json from GitHub and return it parsed.
    #[cfg_attr(feature = "tracing", tracing::instrument(skip_all))]
    pub fn load() -> Result<Self, crate::Error> {
        let bytes = http_get(REGISTRY_URL)?;
        Ok(serde_json::from_slice(&bytes)?)
    }

    /// Download a phantom's JSON and every NIfTI it references into
    /// `cache_dir`. Returns the path to the .json of the downloaded phantom.
    /// Re-running this does nothing as phantoms are immutable and cached.
    ///
    /// Safe to call concurrently for the same phantom and `cache_dir`, from
    /// several threads or processes: every file is downloaded into a temporary
    /// file next to it and renamed into place once complete, so a cached file
    /// is never seen half-written, and an interrupted download leaves no
    /// truncated file behind.
    #[cfg_attr(
        feature = "tracing",
        tracing::instrument(skip_all, fields(collection, name))
    )]
    pub fn load_registry_phantom(
        &self,
        collection: &str,
        name: &str,
        cache_dir: &Path,
    ) -> Result<PathBuf, crate::Error> {
        self.load_registry_phantom_from(ZENODO_FILE_URL, collection, name, cache_dir)
    }

    /// [`Self::load_registry_phantom`] with the file URL template
    /// (`{record_id}`, `{filename}`) as a parameter, so tests can point it at
    /// a local server.
    fn load_registry_phantom_from(
        &self,
        file_url: &str,
        collection: &str,
        name: &str,
        cache_dir: &Path,
    ) -> Result<PathBuf, crate::Error> {
        let doi = &self
            .get(collection)
            .ok_or_else(|| crate::Error::CollectionLookupError(collection.to_owned()))?
            .doi;

        let dir = cache_dir.join(format!("{collection}-{}", doi.replace('/', "_")));
        std::fs::create_dir_all(&dir)?;

        let record_id = zenodo_record_id(doi)?;
        let json_path = download_json(file_url, &dir, collection, record_id, name)?;
        let phantom = BiftiPhantom::load(&json_path)?;
        for filename in phantom.referenced_nifti_files() {
            download_to(file_url, &dir, record_id, &filename.to_string_lossy())?;
        }
        Ok(json_path)
    }
}

/// A registered Zenodo record and the phantom files it contains.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, JsonSchema)]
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
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, JsonSchema)]
#[serde(untagged)]
pub enum PhantomEntry {
    File(String),
    Group(PhantomGroup),
}

/// A named, purely organizational grouping of phantom entries. Carries no
/// file of its own; `phantoms` may again mix filenames and further groups.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, JsonSchema)]
pub struct PhantomGroup {
    pub group: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub description: Option<String>,
    /// Filename (from within this group, at any depth) representative of the group.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub default: Option<String>,
    pub phantoms: Vec<PhantomEntry>,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, JsonSchema)]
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

// ===========================================================================
// Internals
// ===========================================================================

fn zenodo_record_id(doi: &str) -> Result<&str, crate::Error> {
    ZENODO_ID_REGEX
        .captures(doi)
        .map(|caps| caps.get(1).unwrap().as_str())
        .ok_or_else(|| crate::Error::InvalidDoi(doi.to_owned()))
}

#[cfg_attr(feature = "tracing", tracing::instrument)]
fn http_get(url: &str) -> Result<Vec<u8>, crate::Error> {
    let mut res = ureq::get(url).call()?;
    let mut buf = Vec::new();
    res.body_mut().as_reader().read_to_end(&mut buf)?;
    Ok(buf)
}

fn file_url(template: &str, record_id: &str, filename: &str) -> String {
    template
        .replace("{record_id}", record_id)
        .replace("{filename}", filename)
}

/// Write `bytes` to `dest` atomically: into a uniquely named temporary file in
/// the same directory (so the rename stays on one filesystem), flushed to disk,
/// then renamed over `dest`. Readers see either no file or the complete one,
/// never a partly written one, and a crash leaves at most a stray temporary
/// file, never a truncated `dest`. Concurrent writers of the same `dest` each
/// use their own temporary file; the last rename wins, and as every writer
/// writes the same bytes (the DOI is immutable) that is harmless.
fn write_atomic(dest: &Path, bytes: &[u8]) -> Result<(), crate::Error> {
    // The process id keeps processes apart, the counter threads within one,
    // and the random part guards against a recycled pid of a crashed process.
    static COUNTER: AtomicU64 = AtomicU64::new(0);
    let dir = dest.parent().ok_or(crate::Error::NoParent)?;
    let file_name = dest
        .file_name()
        .ok_or(crate::Error::NoParent)?
        .to_string_lossy();
    let tmp = dir.join(format!(
        ".{file_name}.{}-{}-{:016x}.tmp",
        std::process::id(),
        COUNTER.fetch_add(1, Ordering::Relaxed),
        RandomState::new().hash_one(0u8),
    ));

    let result = (|| {
        let mut file = std::fs::File::create_new(&tmp)?;
        file.write_all(bytes)?;
        file.sync_all()?;
        drop(file);
        std::fs::rename(&tmp, dest)
    })();
    if result.is_err() {
        let _ = std::fs::remove_file(&tmp);
    }
    Ok(result?)
}

/// Download `filename` from the Zenodo record `record_id` into `dir`. A no-op
/// if the file is already cached (the DOI guarantees identical bytes).
#[cfg_attr(feature = "tracing", tracing::instrument(skip(template)))]
fn download_to(
    template: &str,
    dir: &Path,
    record_id: &str,
    filename: &str,
) -> Result<PathBuf, crate::Error> {
    let dest = dir.join(filename);
    if !dest.exists() {
        write_atomic(&dest, &http_get(&file_url(template, record_id, filename))?)?;
    }
    Ok(dest)
}

/// Resolve a phantom JSON following the spec lookup order (REGISTRY.md):
/// try fetching `name` directly from the Zenodo record, else fall back to
/// downloading `configs.tar` and extracting `name` from it. `configs.tar` is
/// cached to `dir/configs.tar` so multiple calls only download it once.
#[cfg_attr(feature = "tracing", tracing::instrument(skip(template, dir)))]
fn download_json(
    template: &str,
    dir: &Path,
    collection: &str,
    record_id: &str,
    name: &str,
) -> Result<PathBuf, crate::Error> {
    let dest = dir.join(name);
    if dest.exists() {
        return Ok(dest);
    }

    if let Ok(bytes) = http_get(&file_url(template, record_id, &urlencoding::encode(name))) {
        write_atomic(&dest, &bytes)?;
        return Ok(dest);
    }

    let archive = download_to(template, dir, record_id, "configs.tar")?;
    let mut tar = tar::Archive::new(std::fs::File::open(&archive)?);
    let mut entry = tar
        .entries()?
        .filter_map(Result::ok)
        .find(|e| e.path().is_ok_and(|p| p.as_ref() == Path::new(name)))
        .ok_or_else(|| crate::Error::PhantomLookupError {
            collection: collection.to_owned(),
            phantom: name.to_owned(),
        })?;
    let mut buf = Vec::new();
    entry.read_to_end(&mut buf)?;
    write_atomic(&dest, &buf)?;
    Ok(dest)
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::{DEFAULT_MAX_SUBSTEPS, Phantom, Volume, VolumeData};
    use std::{
        io::{BufRead, BufReader},
        net::{TcpListener, TcpStream},
        sync::{Arc, Barrier},
        time::Duration,
    };

    const RECORD_ID: &str = "4242";
    const NAME: &str = "race.json";

    /// The files of a fake Zenodo record: the phantom JSON is only inside
    /// configs.tar (as in endres-brainweb-001), so both lookup paths run.
    fn record_files(scratch: &Path) -> HashMap<String, Vec<u8>> {
        let mut files = HashMap::new();
        for (name, value) in [("density.nii", 1.0f32), ("dB0.nii", 5.0f32)] {
            let volume = Volume {
                affine: [
                    [1.0, 0.0, 0.0, 0.0],
                    [0.0, 1.0, 0.0, 0.0],
                    [0.0, 0.0, 1.0, 0.0],
                ],
                shape: [32, 32, 32],
                data: VolumeData::Float32(vec![value; 32 * 32 * 32]),
            };
            let path = scratch.join(name);
            crate::nifti_write::write_stack(&path, &[&volume]).unwrap();
            files.insert(name.to_owned(), std::fs::read(&path).unwrap());
        }

        let json = serde_json::json!({
            "$schema": "https://raw.githubusercontent.com/mrx-org/bifti-phantoms/refs/heads/main/bifti-phantom-v1.schema.json",
            "units": { "gyro": "MHz/T", "B0": "T", "T1": "s", "T2": "s", "T2'": "s",
                       "ADC": "10^-3 mm^2/s", "dB0": "Hz", "B1+": "rel", "B1-": "rel" },
            "system": { "gyro": 42.5764, "B0": 3.0 },
            "tissues": { "t": { "density": "density.nii[0]", "T1": 1.0, "T2": 0.1,
                                "T2'": 0.05, "ADC": 1.0, "dB0": "dB0.nii[0]",
                                "B1+": [1.0], "B1-": [1.0] } }
        });
        // Pad the JSON so it takes more than one write to transfer.
        let json = format!("{json}{}", " ".repeat(64 * 1024)).into_bytes();
        let mut tar = tar::Builder::new(Vec::new());
        let mut header = tar::Header::new_gnu();
        header.set_size(json.len() as u64);
        header.set_mode(0o644);
        header.set_cksum();
        tar.append_data(&mut header, NAME, json.as_slice()).unwrap();
        files.insert("configs.tar".to_owned(), tar.into_inner().unwrap());
        files
    }

    /// A minimal HTTP/1.1 server answering `GET /records/<id>/files/<name>/content`
    /// from `files` (404 otherwise), sending each body in small, delayed chunks so
    /// concurrent downloads of the same file overlap.
    fn serve(files: HashMap<String, Vec<u8>>) -> String {
        let listener = TcpListener::bind("127.0.0.1:0").unwrap();
        let addr = listener.local_addr().unwrap();
        let files = Arc::new(files);
        std::thread::spawn(move || {
            for stream in listener.incoming().flatten() {
                let files = Arc::clone(&files);
                std::thread::spawn(move || respond(stream, &files));
            }
        });
        format!("http://{addr}/records/{{record_id}}/files/{{filename}}/content")
    }

    fn respond(mut stream: TcpStream, files: &HashMap<String, Vec<u8>>) {
        let mut reader = BufReader::new(stream.try_clone().unwrap());
        let mut request_line = String::new();
        reader.read_line(&mut request_line).unwrap();
        loop {
            let mut line = String::new();
            if reader.read_line(&mut line).unwrap() == 0 || line == "\r\n" {
                break;
            }
        }
        let path = request_line.split_whitespace().nth(1).unwrap_or("");
        let prefix = format!("/records/{RECORD_ID}/files/");
        let name = path
            .strip_prefix(&prefix)
            .and_then(|rest| rest.strip_suffix("/content"))
            .map(|n| urlencoding::decode(n).unwrap().into_owned());
        let Some(body) = name.and_then(|n| files.get(&n)) else {
            let _ = stream.write_all(
                b"HTTP/1.1 404 Not Found\r\nContent-Length: 0\r\nConnection: close\r\n\r\n",
            );
            return;
        };
        let head = format!(
            "HTTP/1.1 200 OK\r\nContent-Length: {}\r\nConnection: close\r\n\r\n",
            body.len()
        );
        if stream.write_all(head.as_bytes()).is_err() {
            return;
        }
        for chunk in body.chunks(16 * 1024) {
            if stream.write_all(chunk).is_err() {
                return;
            }
            std::thread::sleep(Duration::from_millis(2));
        }
    }

    fn registry() -> Registry {
        let collection = Collection {
            description: String::new(),
            keywords: Vec::new(),
            authors: Vec::new(),
            license: "CC0-1.0".to_owned(),
            doi: format!("10.5281/zenodo.{RECORD_ID}"),
            phantoms: vec![PhantomEntry::File(NAME.to_owned())],
        };
        Registry(HashMap::from([("test-race-001".to_owned(), collection)]))
    }

    /// Several threads load the same uncached phantom at once: none may see a
    /// partly written JSON, configs.tar or NIfTI, and no temporary file may be
    /// left behind.
    #[test]
    fn concurrent_downloads_of_the_same_phantom_never_see_partial_files() {
        const THREADS: usize = 8;
        const ROUNDS: usize = 5;
        let scratch = std::env::temp_dir().join(format!("bifti-race-{}", std::process::id()));
        std::fs::create_dir_all(&scratch).unwrap();
        let url = serve(record_files(&scratch));
        let registry = Arc::new(registry());

        for round in 0..ROUNDS {
            let cache = scratch.join(format!("cache-{round}"));
            let barrier = Arc::new(Barrier::new(THREADS));
            let handles: Vec<_> = (0..THREADS)
                .map(|_| {
                    let (registry, barrier, url, cache) = (
                        Arc::clone(&registry),
                        Arc::clone(&barrier),
                        url.clone(),
                        cache.clone(),
                    );
                    std::thread::spawn(move || {
                        barrier.wait();
                        let path = registry
                            .load_registry_phantom_from(&url, "test-race-001", NAME, &cache)
                            .map_err(|e| e.to_string())?;
                        let phantom = Phantom::load(&path, DEFAULT_MAX_SUBSTEPS)
                            .map_err(|e| e.to_string())?;
                        Ok::<_, String>(phantom.tissues["t"].density.shape)
                    })
                })
                .collect();
            for handle in handles {
                assert_eq!(handle.join().unwrap(), Ok([32, 32, 32]), "round {round}");
            }

            let dir = cache.join("test-race-001-10.5281_zenodo.4242");
            let mut left: Vec<_> = std::fs::read_dir(&dir)
                .unwrap()
                .map(|e| e.unwrap().file_name().into_string().unwrap())
                .collect();
            left.sort();
            assert_eq!(left, ["configs.tar", "dB0.nii", "density.nii", NAME]);
        }
        std::fs::remove_dir_all(&scratch).unwrap();
    }

    #[test]
    fn write_atomic_replaces_and_cleans_up() {
        let dir = std::env::temp_dir().join(format!("bifti-atomic-{}", std::process::id()));
        std::fs::create_dir_all(&dir).unwrap();
        let dest = dir.join("file.json");
        write_atomic(&dest, b"first").unwrap();
        write_atomic(&dest, b"second").unwrap();
        assert_eq!(std::fs::read(&dest).unwrap(), b"second");
        assert_eq!(std::fs::read_dir(&dir).unwrap().count(), 1);
        std::fs::remove_dir_all(&dir).unwrap();
    }
}
