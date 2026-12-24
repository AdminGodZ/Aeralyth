use std::fmt;

use bytes::Bytes;

use crate::e2ee::{MAX_MANIFEST_CIPHERTEXT, MAX_SHARE_WRAPPERS};

const MAGIC: &[u8; 4] = b"AVLT";
const VERSION: u8 = 1;
const NODE_PUBLICATION: u8 = 1;
const SHARE_DIRECTORY: u8 = 2;
const CREATE_SHARE: u8 = 3;
const PUBLISH_EPOCH: u8 = 4;
const FOLDER_BATCH: u8 = 5;
const INLINE_UPLOAD_BATCH: u8 = 6;
const CREATE_SHARE_LINK: u8 = 7;
pub const MAX_INLINE_UPLOADS: usize = 64;
/// One full 4 MiB crypto chunk and its tag, rounded up. The request body limit
/// bounds what a batch holds in memory, whatever the size of its files.
pub const MAX_INLINE_UPLOAD_BYTES: usize = 4 * 1024 * 1024 + 64 * 1024;
const NULL_LENGTH: u32 = u32::MAX;

#[derive(Debug)]
pub struct WireError(&'static str);

impl fmt::Display for WireError {
    fn fmt(&self, formatter: &mut fmt::Formatter<'_>) -> fmt::Result {
        formatter.write_str(self.0)
    }
}

impl std::error::Error for WireError {}

pub struct CompletedPart {
    pub part_number: i32,
    pub etag: String,
    pub checksum_sha256: String,
}

pub struct NodePublication {
    pub parts: Vec<CompletedPart>,
    pub bootstrap_cbor: Bytes,
    pub bootstrap_signature: Bytes,
    pub encrypted_manifest: Bytes,
    pub wrappers: Vec<Bytes>,
}

pub struct FolderBatchPublication {
    pub records: Vec<NodePublication>,
}

pub struct InlineUpload {
    pub parent_id: Option<String>,
    pub chunk_count: u32,
    pub record: NodePublication,
    pub content: Bytes,
}

pub struct InlineUploadBatch {
    pub uploads: Vec<InlineUpload>,
}

pub struct ShareDirectoryPublication {
    pub directory_cbor: Option<Bytes>,
    pub directory_signature: Option<Bytes>,
    pub wrappers: Vec<Bytes>,
}

pub struct SignedEnvelope {
    pub canonical_cbor: Bytes,
    pub signature: Bytes,
}

pub struct OwnerEpochKey {
    pub wrapper_id: Bytes,
    pub ciphertext: Bytes,
}

pub struct CreateSharePublication {
    pub share_id: String,
    pub root_node_id: String,
    pub recipient_id: String,
    pub recipient_key_version: u64,
    pub wrappers: Vec<Bytes>,
    pub envelopes: Vec<SignedEnvelope>,
    pub owner_epoch_key: OwnerEpochKey,
}

/// A link share: wrappers for one epoch whose key only the link holds. The
/// server keeps the SHA-256 of the access token a browser derives from it.
pub struct CreateShareLinkPublication {
    pub share_id: String,
    pub root_node_id: String,
    pub access_hash: Bytes,
    pub access_scope: String,
    /// Milliseconds since the Unix epoch; zero means the link never expires.
    pub expires_at_ms: u64,
    pub wrappers: Vec<Bytes>,
    pub owner_epoch_key: OwnerEpochKey,
}

pub struct PublishEpochPublication {
    pub fence_snapshot_hash: Bytes,
    pub wrappers: Vec<Bytes>,
    pub envelopes: Vec<SignedEnvelope>,
    pub owner_epoch_key: OwnerEpochKey,
}

pub fn decode_node_publication(input: Bytes) -> Result<NodePublication, WireError> {
    let mut reader = Reader::new(input, NODE_PUBLICATION)?;
    let part_count = reader.count(10_000)?;
    let mut parts = Vec::with_capacity(part_count);
    for _ in 0..part_count {
        let part_number =
            i32::try_from(reader.u32()?).map_err(|_| WireError("upload part number is invalid"))?;
        parts.push(CompletedPart {
            part_number,
            etag: reader.text(1_024)?,
            checksum_sha256: reader.text(256)?,
        });
    }
    let publication = reader.node_publication(parts)?;
    reader.finish()?;
    Ok(publication)
}

pub fn decode_folder_batch(input: Bytes) -> Result<FolderBatchPublication, WireError> {
    let mut reader = Reader::new(input, FOLDER_BATCH)?;
    let count = reader.count(100)?;
    if count == 0 {
        return Err(WireError("folder publication batch is empty"));
    }
    let records = (0..count)
        .map(|_| reader.node_publication(Vec::new()))
        .collect::<Result<Vec<_>, _>>()?;
    reader.finish()?;
    Ok(FolderBatchPublication { records })
}

pub fn decode_inline_upload_batch(input: Bytes) -> Result<InlineUploadBatch, WireError> {
    let mut reader = Reader::new(input, INLINE_UPLOAD_BATCH)?;
    let count = reader.count(MAX_INLINE_UPLOADS)?;
    if count == 0 {
        return Err(WireError("inline upload batch is empty"));
    }
    let uploads = (0..count)
        .map(|_| {
            let parent_id = reader
                .optional_bytes(128)?
                .map(|value| {
                    std::str::from_utf8(&value)
                        .map(str::to_owned)
                        .map_err(|_| WireError("vault binary text is not UTF-8"))
                })
                .transpose()?;
            Ok(InlineUpload {
                parent_id,
                chunk_count: reader.u32()?,
                record: reader.node_publication(Vec::new())?,
                content: reader.bytes(MAX_INLINE_UPLOAD_BYTES)?,
            })
        })
        .collect::<Result<Vec<_>, _>>()?;
    reader.finish()?;
    Ok(InlineUploadBatch { uploads })
}

pub fn decode_share_directory(input: Bytes) -> Result<ShareDirectoryPublication, WireError> {
    let mut reader = Reader::new(input, SHARE_DIRECTORY)?;
    let publication = ShareDirectoryPublication {
        directory_cbor: reader.optional_bytes(4_096)?,
        directory_signature: reader.optional_fixed_bytes(64)?,
        wrappers: reader.bytes_array(MAX_SHARE_WRAPPERS, 65_536)?,
    };
    reader.finish()?;
    Ok(publication)
}

pub fn decode_create_share(input: Bytes) -> Result<CreateSharePublication, WireError> {
    let mut reader = Reader::new(input, CREATE_SHARE)?;
    let publication = CreateSharePublication {
        share_id: reader.text(128)?,
        root_node_id: reader.text(128)?,
        recipient_id: reader.text(128)?,
        recipient_key_version: reader.u64()?,
        wrappers: reader.bytes_array(MAX_SHARE_WRAPPERS, 65_536)?,
        envelopes: reader.envelopes()?,
        owner_epoch_key: reader.owner_epoch_key()?,
    };
    reader.finish()?;
    Ok(publication)
}

pub fn decode_create_share_link(input: Bytes) -> Result<CreateShareLinkPublication, WireError> {
    let mut reader = Reader::new(input, CREATE_SHARE_LINK)?;
    let publication = CreateShareLinkPublication {
        share_id: reader.text(128)?,
        root_node_id: reader.text(128)?,
        access_hash: reader.fixed_bytes(32)?,
        access_scope: reader.text(16)?,
        expires_at_ms: reader.u64()?,
        wrappers: reader.bytes_array(MAX_SHARE_WRAPPERS, 65_536)?,
        owner_epoch_key: reader.owner_epoch_key()?,
    };
    reader.finish()?;
    Ok(publication)
}

pub fn decode_publish_epoch(input: Bytes) -> Result<PublishEpochPublication, WireError> {
    let mut reader = Reader::new(input, PUBLISH_EPOCH)?;
    let publication = PublishEpochPublication {
        fence_snapshot_hash: reader.fixed_bytes(32)?,
        wrappers: reader.bytes_array(MAX_SHARE_WRAPPERS, 65_536)?,
        envelopes: reader.envelopes()?,
        owner_epoch_key: reader.owner_epoch_key()?,
    };
    reader.finish()?;
    Ok(publication)
}

struct Reader {
    input: Bytes,
    offset: usize,
}

impl Reader {
    fn new(input: Bytes, expected_kind: u8) -> Result<Self, WireError> {
        if input.len() < 8
            || &input[..4] != MAGIC
            || input[4] != VERSION
            || input[5] != expected_kind
            || input[6] != 0
            || input[7] != 0
        {
            return Err(WireError("vault binary publication header is invalid"));
        }
        Ok(Self { input, offset: 8 })
    }

    fn finish(&self) -> Result<(), WireError> {
        if self.offset == self.input.len() {
            Ok(())
        } else {
            Err(WireError("vault binary publication has trailing bytes"))
        }
    }

    fn count(&mut self, maximum: usize) -> Result<usize, WireError> {
        let count = usize::try_from(self.u32()?)
            .map_err(|_| WireError("vault binary array length is invalid"))?;
        if count > maximum {
            return Err(WireError("vault binary array is too large"));
        }
        Ok(count)
    }

    fn u32(&mut self) -> Result<u32, WireError> {
        Ok(u32::from_be_bytes(
            self.take(4)?.as_ref().try_into().expect("four-byte slice"),
        ))
    }

    fn u64(&mut self) -> Result<u64, WireError> {
        Ok(u64::from_be_bytes(
            self.take(8)?.as_ref().try_into().expect("eight-byte slice"),
        ))
    }

    fn text(&mut self, maximum: usize) -> Result<String, WireError> {
        let value = self.bytes(maximum)?;
        std::str::from_utf8(&value)
            .map(str::to_owned)
            .map_err(|_| WireError("vault binary text is not UTF-8"))
    }

    fn bytes(&mut self, maximum: usize) -> Result<Bytes, WireError> {
        let length = self.length()?;
        if length > maximum {
            return Err(WireError("vault binary field is too large"));
        }
        self.take(length)
    }

    fn fixed_bytes(&mut self, length: usize) -> Result<Bytes, WireError> {
        let value = self.bytes(length)?;
        if value.len() != length {
            return Err(WireError("vault binary field has an invalid length"));
        }
        Ok(value)
    }

    fn optional_bytes(&mut self, maximum: usize) -> Result<Option<Bytes>, WireError> {
        let encoded_length = self.u32()?;
        if encoded_length == NULL_LENGTH {
            return Ok(None);
        }
        let length = usize::try_from(encoded_length)
            .map_err(|_| WireError("vault binary field length is invalid"))?;
        if length > maximum {
            return Err(WireError("vault binary field is too large"));
        }
        self.take(length).map(Some)
    }

    fn optional_fixed_bytes(&mut self, length: usize) -> Result<Option<Bytes>, WireError> {
        let value = self.optional_bytes(length)?;
        if value.as_ref().is_some_and(|value| value.len() != length) {
            return Err(WireError("vault binary field has an invalid length"));
        }
        Ok(value)
    }

    fn bytes_array(
        &mut self,
        maximum_count: usize,
        maximum_item_bytes: usize,
    ) -> Result<Vec<Bytes>, WireError> {
        let count = self.count(maximum_count)?;
        (0..count).map(|_| self.bytes(maximum_item_bytes)).collect()
    }

    fn envelopes(&mut self) -> Result<Vec<SignedEnvelope>, WireError> {
        let count = self.count(1_024)?;
        (0..count)
            .map(|_| {
                Ok(SignedEnvelope {
                    canonical_cbor: self.bytes(131_072)?,
                    signature: self.fixed_bytes(64)?,
                })
            })
            .collect()
    }

    fn owner_epoch_key(&mut self) -> Result<OwnerEpochKey, WireError> {
        Ok(OwnerEpochKey {
            wrapper_id: self.fixed_bytes(16)?,
            ciphertext: self.bytes(49)?,
        })
    }

    fn node_publication(
        &mut self,
        parts: Vec<CompletedPart>,
    ) -> Result<NodePublication, WireError> {
        Ok(NodePublication {
            parts,
            bootstrap_cbor: self.bytes(65_536)?,
            bootstrap_signature: self.fixed_bytes(64)?,
            encrypted_manifest: self.bytes(MAX_MANIFEST_CIPHERTEXT)?,
            wrappers: self.bytes_array(4_096, 65_536)?,
        })
    }

    fn length(&mut self) -> Result<usize, WireError> {
        usize::try_from(self.u32()?).map_err(|_| WireError("vault binary field length is invalid"))
    }

    fn take(&mut self, length: usize) -> Result<Bytes, WireError> {
        let end = self
            .offset
            .checked_add(length)
            .filter(|end| *end <= self.input.len())
            .ok_or(WireError("vault binary publication ended unexpectedly"))?;
        let value = self.input.slice(self.offset..end);
        self.offset = end;
        Ok(value)
    }
}

#[cfg(test)]
mod tests {
    use std::hint::black_box;
    use std::time::Instant;

    use base64::{Engine as _, engine::general_purpose::URL_SAFE_NO_PAD};

    use super::*;

    #[test]
    fn node_publication_slices_raw_fields_without_copying() {
        let mut input = header(NODE_PUBLICATION);
        push_u32(&mut input, 0);
        push_bytes(&mut input, &[1, 2, 3]);
        push_bytes(&mut input, &[4; 64]);
        push_bytes(&mut input, &[5, 6]);
        push_u32(&mut input, 1);
        push_bytes(&mut input, &[7, 8, 9]);
        let input = Bytes::from(input);
        let original_pointer = input.as_ptr() as usize;

        let decoded = decode_node_publication(input.clone()).unwrap();

        assert_eq!(decoded.bootstrap_cbor.as_ref(), &[1, 2, 3]);
        assert_eq!(decoded.wrappers[0].as_ref(), &[7, 8, 9]);
        let bootstrap_pointer = decoded.bootstrap_cbor.as_ptr() as usize;
        let wrapper_pointer = decoded.wrappers[0].as_ptr() as usize;
        assert!(bootstrap_pointer >= original_pointer);
        assert!(wrapper_pointer < original_pointer + input.len());
    }

    #[test]
    fn decodes_the_browser_version_one_node_fixture() {
        let fixture = format!(
            "41564c5401010000000000010000000700000001650000000163000000020102\
             00000040{}0000000304050600000001000000020708",
            "03".repeat(64),
        );
        let publication = decode_node_publication(bytes_from_hex(&fixture)).unwrap();

        assert_eq!(publication.parts.len(), 1);
        assert_eq!(publication.parts[0].part_number, 7);
        assert_eq!(publication.parts[0].etag, "e");
        assert_eq!(publication.parts[0].checksum_sha256, "c");
        assert_eq!(publication.bootstrap_cbor.as_ref(), &[1, 2]);
        assert_eq!(publication.bootstrap_signature.as_ref(), &[3; 64]);
        assert_eq!(publication.encrypted_manifest.as_ref(), &[4, 5, 6]);
        assert_eq!(publication.wrappers[0].as_ref(), &[7, 8]);
    }

    #[test]
    fn decodes_parent_ordered_browser_folder_batch_fixture() {
        let mut fixture = header(FOLDER_BATCH);
        push_u32(&mut fixture, 2);
        for marker in [1_u8, 2_u8] {
            push_bytes(&mut fixture, &[marker, marker + 1]);
            push_bytes(&mut fixture, &[marker + 2; 64]);
            push_bytes(&mut fixture, &[marker + 3; 16]);
            push_u32(&mut fixture, 1);
            push_bytes(&mut fixture, &[marker + 4, marker + 5]);
        }

        let batch = decode_folder_batch(Bytes::from(fixture)).unwrap();

        assert_eq!(batch.records.len(), 2);
        assert!(batch.records.iter().all(|record| record.parts.is_empty()));
        assert_eq!(batch.records[0].bootstrap_cbor.as_ref(), &[1, 2]);
        assert_eq!(batch.records[1].bootstrap_cbor.as_ref(), &[2, 3]);
        assert_eq!(batch.records[1].wrappers[0].as_ref(), &[6, 7]);
    }

    #[test]
    fn decodes_browser_inline_upload_batch_fixture() {
        let mut fixture = header(INLINE_UPLOAD_BATCH);
        push_u32(&mut fixture, 2);
        for (marker, parent) in [(1_u8, Some(b"fil_parent".as_slice())), (2_u8, None)] {
            match parent {
                Some(parent) => push_bytes(&mut fixture, parent),
                None => push_u32(&mut fixture, NULL_LENGTH),
            }
            push_u32(&mut fixture, 1);
            push_bytes(&mut fixture, &[marker, marker + 1]);
            push_bytes(&mut fixture, &[marker + 2; 64]);
            push_bytes(&mut fixture, &[marker + 3; 16]);
            push_u32(&mut fixture, 1);
            push_bytes(&mut fixture, &[marker + 4, marker + 5]);
            push_bytes(&mut fixture, &[marker + 6; 3]);
        }
        let fixture = Bytes::from(fixture);
        let original_pointer = fixture.as_ptr() as usize;

        let batch = decode_inline_upload_batch(fixture.clone()).unwrap();

        assert_eq!(batch.uploads.len(), 2);
        assert_eq!(batch.uploads[0].parent_id.as_deref(), Some("fil_parent"));
        assert_eq!(batch.uploads[1].parent_id, None);
        assert_eq!(batch.uploads[1].chunk_count, 1);
        assert_eq!(batch.uploads[1].record.bootstrap_cbor.as_ref(), &[2, 3]);
        assert_eq!(batch.uploads[0].content.as_ref(), &[7; 3]);
        // Ciphertext is sliced out of the request allocation, never copied.
        let content_pointer = batch.uploads[1].content.as_ptr() as usize;
        assert!(content_pointer >= original_pointer);
        assert!(content_pointer < original_pointer + fixture.len());
    }

    #[test]
    fn owner_epoch_keys_may_name_the_shared_item() {
        let encode = |ciphertext: &[u8]| {
            let mut input = header(PUBLISH_EPOCH);
            push_bytes(&mut input, &[1; 32]);
            push_u32(&mut input, 1);
            push_bytes(&mut input, &[2, 3]);
            push_u32(&mut input, 0);
            push_bytes(&mut input, &[3; 16]);
            push_bytes(&mut input, ciphertext);
            Bytes::from(input)
        };
        for length in [48, 49] {
            let ciphertext = vec![4; length];
            let decoded = decode_publish_epoch(encode(&ciphertext)).unwrap();
            assert_eq!(decoded.owner_epoch_key.ciphertext, ciphertext);
        }
        assert!(decode_publish_epoch(encode(&[4; 50])).is_err());
    }

    #[test]
    fn inline_upload_batches_are_bounded() {
        let mut empty = header(INLINE_UPLOAD_BATCH);
        push_u32(&mut empty, 0);
        assert!(decode_inline_upload_batch(Bytes::from(empty)).is_err());

        let mut oversized_count = header(INLINE_UPLOAD_BATCH);
        push_u32(&mut oversized_count, MAX_INLINE_UPLOADS as u32 + 1);
        assert!(decode_inline_upload_batch(Bytes::from(oversized_count)).is_err());

        let mut oversized_content = header(INLINE_UPLOAD_BATCH);
        push_u32(&mut oversized_content, 1);
        push_u32(&mut oversized_content, NULL_LENGTH);
        push_u32(&mut oversized_content, 1);
        push_bytes(&mut oversized_content, &[1]);
        push_bytes(&mut oversized_content, &[2; 64]);
        push_bytes(&mut oversized_content, &[3]);
        push_u32(&mut oversized_content, 1);
        push_bytes(&mut oversized_content, &[4]);
        push_bytes(
            &mut oversized_content,
            &vec![5; MAX_INLINE_UPLOAD_BYTES + 1],
        );
        assert!(decode_inline_upload_batch(Bytes::from(oversized_content)).is_err());
    }

    #[test]
    fn decodes_browser_share_publication_fixtures() {
        let directory = format!(
            "41564c5401020000000000010100000040{}00000001000000020506",
            "02".repeat(64),
        );
        let directory = decode_share_directory(bytes_from_hex(&directory)).unwrap();
        assert_eq!(directory.directory_cbor.unwrap().as_ref(), &[1]);
        assert_eq!(directory.directory_signature.unwrap().as_ref(), &[2; 64]);
        assert_eq!(directory.wrappers[0].as_ref(), &[5, 6]);

        let shared_tail = format!(
            "0000000100000002050600000001000000010100000040{}\
             00000010{}00000030{}",
            "02".repeat(64),
            "03".repeat(16),
            "04".repeat(48),
        );
        let created = format!(
            "41564c5401030000000000057368725f610000000566696c5f62\
             000000057573725f630000000000000007{shared_tail}"
        );
        let created = decode_create_share(bytes_from_hex(&created)).unwrap();
        assert_eq!(created.share_id, "shr_a");
        assert_eq!(created.root_node_id, "fil_b");
        assert_eq!(created.recipient_id, "usr_c");
        assert_eq!(created.recipient_key_version, 7);
        assert_eq!(created.wrappers[0].as_ref(), &[5, 6]);
        assert_eq!(created.envelopes[0].canonical_cbor.as_ref(), &[1]);
        assert_eq!(created.envelopes[0].signature.as_ref(), &[2; 64]);
        assert_eq!(created.owner_epoch_key.wrapper_id.as_ref(), &[3; 16]);
        assert_eq!(created.owner_epoch_key.ciphertext.as_ref(), &[4; 48]);

        let epoch = format!("41564c540104000000000020{}{shared_tail}", "08".repeat(32),);
        let epoch = decode_publish_epoch(bytes_from_hex(&epoch)).unwrap();
        assert_eq!(epoch.fence_snapshot_hash.as_ref(), &[8; 32]);
        assert_eq!(epoch.wrappers[0].as_ref(), &[5, 6]);
        assert_eq!(epoch.envelopes[0].canonical_cbor.as_ref(), &[1]);
        assert_eq!(epoch.owner_epoch_key.wrapper_id.as_ref(), &[3; 16]);
    }

    #[test]
    fn decodes_browser_share_link_publication() {
        let mut input = header(CREATE_SHARE_LINK);
        push_bytes(&mut input, b"shr_link");
        push_bytes(&mut input, b"fil_root");
        push_bytes(&mut input, &[9; 32]);
        push_bytes(&mut input, b"account");
        push_u64(&mut input, 1_800_000_000_000);
        push_u32(&mut input, 2);
        push_bytes(&mut input, &[5, 6]);
        push_bytes(&mut input, &[7]);
        push_bytes(&mut input, &[3; 16]);
        push_bytes(&mut input, &[4; 48]);

        let link = decode_create_share_link(Bytes::from(input.clone())).unwrap();
        assert_eq!(link.share_id, "shr_link");
        assert_eq!(link.root_node_id, "fil_root");
        assert_eq!(link.access_hash.as_ref(), &[9; 32]);
        assert_eq!(link.access_scope, "account");
        assert_eq!(link.expires_at_ms, 1_800_000_000_000);
        assert_eq!(link.wrappers.len(), 2);
        assert_eq!(link.wrappers[0].as_ref(), &[5, 6]);
        assert_eq!(link.wrappers[1].as_ref(), &[7]);
        assert_eq!(link.owner_epoch_key.wrapper_id.as_ref(), &[3; 16]);
        assert_eq!(link.owner_epoch_key.ciphertext.as_ref(), &[4; 48]);

        // A recipient share publication is a different kind.
        let mut wrong_kind = input.clone();
        wrong_kind[5] = CREATE_SHARE;
        assert!(decode_create_share_link(Bytes::from(wrong_kind)).is_err());
        let mut trailing = input.clone();
        trailing.push(0);
        assert!(decode_create_share_link(Bytes::from(trailing)).is_err());
        assert!(decode_create_share_link(Bytes::from(input[..input.len() - 1].to_vec())).is_err());

        let mut short_hash = header(CREATE_SHARE_LINK);
        push_bytes(&mut short_hash, b"shr_link");
        push_bytes(&mut short_hash, b"fil_root");
        push_bytes(&mut short_hash, &[9; 31]);
        assert!(decode_create_share_link(Bytes::from(short_hash)).is_err());
    }

    #[test]
    fn representative_share_publication_reuses_one_request_allocation() {
        const WRAPPER_COUNT: usize = 1_024;
        const WRAPPER_BYTES: usize = 4 * 1_024;
        const ENVELOPE_COUNT: usize = 128;
        const ENVELOPE_BYTES: usize = 512;
        const REPEATS: usize = 16;

        let mut input = header(CREATE_SHARE);
        push_bytes(&mut input, b"shr_representative");
        push_bytes(&mut input, b"fil_representative");
        push_bytes(&mut input, b"usr_representative");
        push_u64(&mut input, 7);
        push_u32(&mut input, WRAPPER_COUNT as u32);
        let wrapper = vec![7_u8; WRAPPER_BYTES];
        for _ in 0..WRAPPER_COUNT {
            push_bytes(&mut input, &wrapper);
        }
        push_u32(&mut input, ENVELOPE_COUNT as u32);
        let envelope = vec![8_u8; ENVELOPE_BYTES];
        for _ in 0..ENVELOPE_COUNT {
            push_bytes(&mut input, &envelope);
            push_bytes(&mut input, &[9_u8; 64]);
        }
        push_bytes(&mut input, &[3; 16]);
        push_bytes(&mut input, &[4; 48]);
        let input = Bytes::from(input);
        let allocation_start = input.as_ptr() as usize;
        let allocation_end = allocation_start + input.len();

        let decoded = decode_create_share(input.clone()).unwrap();
        assert_eq!(decoded.wrappers.len(), WRAPPER_COUNT);
        assert_eq!(decoded.envelopes.len(), ENVELOPE_COUNT);
        let copied_binary_field_bytes = decoded
            .wrappers
            .iter()
            .chain(
                decoded
                    .envelopes
                    .iter()
                    .flat_map(|envelope| [&envelope.canonical_cbor, &envelope.signature]),
            )
            .chain([
                &decoded.owner_epoch_key.wrapper_id,
                &decoded.owner_epoch_key.ciphertext,
            ])
            .filter(|field| {
                let pointer = field.as_ptr() as usize;
                pointer < allocation_start || pointer + field.len() > allocation_end
            })
            .map(|field| field.len())
            .sum::<usize>();
        assert_eq!(copied_binary_field_bytes, 0);

        let started = Instant::now();
        for _ in 0..REPEATS {
            black_box(decode_create_share(input.clone()).unwrap());
        }
        let decode_micros = started.elapsed().as_micros();
        let base64 = URL_SAFE_NO_PAD.encode(&input);
        let base64_started = Instant::now();
        for _ in 0..REPEATS {
            black_box(URL_SAFE_NO_PAD.decode(&base64).unwrap());
        }
        let base64_decode_micros = base64_started.elapsed().as_micros();
        assert!(base64.len() as f64 / input.len() as f64 > 1.33);
        assert!(decode_micros < base64_decode_micros);
        println!(
            "{{\"metric\":\"vault_binary_server_share_decode\",\"bodyBytes\":{},\"base64Bytes\":{},\"wireRatio\":{},\"repeats\":{REPEATS},\"binaryDecodeMicros\":{decode_micros},\"optimisticBase64DecodeMicros\":{base64_decode_micros},\"copiedBinaryFieldBytes\":{copied_binary_field_bytes}}}",
            input.len(),
            base64.len(),
            base64.len() as f64 / input.len() as f64,
        );
    }

    #[test]
    fn rejects_wrong_kinds_trailing_bytes_and_oversized_arrays() {
        let wrong_kind = Bytes::from(header(SHARE_DIRECTORY));
        assert!(decode_node_publication(wrong_kind).is_err());

        let mut trailing = header(SHARE_DIRECTORY);
        push_u32(&mut trailing, NULL_LENGTH);
        push_u32(&mut trailing, NULL_LENGTH);
        push_u32(&mut trailing, 0);
        trailing.push(9);
        assert!(decode_share_directory(Bytes::from(trailing)).is_err());

        let mut oversized = header(NODE_PUBLICATION);
        push_u32(&mut oversized, 10_001);
        assert!(decode_node_publication(Bytes::from(oversized)).is_err());
    }

    fn header(kind: u8) -> Vec<u8> {
        vec![MAGIC[0], MAGIC[1], MAGIC[2], MAGIC[3], VERSION, kind, 0, 0]
    }

    fn push_u32(output: &mut Vec<u8>, value: u32) {
        output.extend_from_slice(&value.to_be_bytes());
    }

    fn push_u64(output: &mut Vec<u8>, value: u64) {
        output.extend_from_slice(&value.to_be_bytes());
    }

    fn push_bytes(output: &mut Vec<u8>, value: &[u8]) {
        push_u32(output, value.len() as u32);
        output.extend_from_slice(value);
    }

    fn bytes_from_hex(value: &str) -> Bytes {
        let compact = value
            .bytes()
            .filter(|byte| !byte.is_ascii_whitespace())
            .collect::<Vec<_>>();
        assert_eq!(compact.len() % 2, 0);
        Bytes::from(
            compact
                .as_chunks::<2>()
                .0
                .iter()
                .map(|pair| u8::from_str_radix(std::str::from_utf8(pair).unwrap(), 16).unwrap())
                .collect::<Vec<_>>(),
        )
    }
}
