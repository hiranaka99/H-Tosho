export const LOCAL_SIG = 0x04034b50;
export const CENTRAL_SIG = 0x02014b50;
export const EOCD_SIG = 0x06054b50;

/** A date as the two 16-bit fields ZIP stores it in. */
export function dosDateTime(date: Date): { time: number; date: number } {
  const year = Math.max(1980, date.getFullYear());
  return {
    time:
      (date.getHours() << 11) |
      (date.getMinutes() << 5) |
      Math.floor(date.getSeconds() / 2),
    date:
      (((year - 1980) & 0x7f) << 9) |
      ((date.getMonth() + 1) << 5) |
      date.getDate(),
  };
}

/** Encode one entry's local header and central record (the payload is written separately). */
export function encodeHeaders(spec: {
  name: string;
  /** 0 = stored, 8 = deflated. */
  method: number;
  crc: number;
  compressedSize: number;
  uncompressedSize: number;
  /** Where the local header starts in the archive. */
  offset: number;
  time: number;
  date: number;
}): { local: Buffer; central: Buffer } {
  const name = Buffer.from(spec.name, "utf8");
  // The fields both records hold, in the same order.
  const shared = Buffer.alloc(26);
  shared.writeUInt16LE(20, 0); // version needed to extract
  shared.writeUInt16LE(0x0800, 2); // flags: UTF-8 name
  shared.writeUInt16LE(spec.method, 4);
  shared.writeUInt16LE(spec.time, 6);
  shared.writeUInt16LE(spec.date, 8);
  shared.writeUInt32LE(spec.crc, 10);
  shared.writeUInt32LE(spec.compressedSize, 14);
  shared.writeUInt32LE(spec.uncompressedSize, 18);
  shared.writeUInt16LE(name.length, 22);
  shared.writeUInt16LE(0, 24); // extra field length

  const localStart = Buffer.alloc(4);
  localStart.writeUInt32LE(LOCAL_SIG, 0);
  const centralStart = Buffer.alloc(6);
  centralStart.writeUInt32LE(CENTRAL_SIG, 0);
  centralStart.writeUInt16LE(20, 4); // version made by
  // Comment length, disk number and attributes stay zero.
  const centralEnd = Buffer.alloc(14);
  centralEnd.writeUInt32LE(spec.offset, 10);
  return {
    local: Buffer.concat([localStart, shared, name]),
    central: Buffer.concat([centralStart, shared, centralEnd, name]),
  };
}

/** The record that ends an archive without a comment. */
export function endOfCentralDirectory(
  count: number,
  centralStart: number,
  centralSize: number
): Buffer {
  const end = Buffer.alloc(22);
  end.writeUInt32LE(EOCD_SIG, 0);
  end.writeUInt16LE(count, 8); // entries on this disk
  end.writeUInt16LE(count, 10); // total entries
  end.writeUInt32LE(centralSize, 12);
  end.writeUInt32LE(centralStart, 16);
  return end;
}
