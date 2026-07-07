const operationalTimeZone = "America/Sao_Paulo";
const operationalDayFormatter = new Intl.DateTimeFormat("en-CA", {
  day: "2-digit",
  month: "2-digit",
  timeZone: operationalTimeZone,
  year: "numeric",
});
const operationalOffsetFormatter = new Intl.DateTimeFormat("en-US", {
  day: "2-digit",
  hour: "2-digit",
  hour12: false,
  minute: "2-digit",
  month: "2-digit",
  second: "2-digit",
  timeZone: operationalTimeZone,
  timeZoneName: "shortOffset",
  year: "numeric",
});

export function getOperationalDayKey(value: string | Date) {
  const date = value instanceof Date ? value : new Date(value);

  if (Number.isNaN(date.getTime())) {
    return "";
  }

  const parts = operationalDayFormatter.formatToParts(date);
  const year = parts.find((part) => part.type === "year")?.value;
  const month = parts.find((part) => part.type === "month")?.value;
  const day = parts.find((part) => part.type === "day")?.value;

  return year && month && day ? `${year}-${month}-${day}` : "";
}

export function getOperationalDayStartIso(value: string | Date = new Date()) {
  const date = value instanceof Date ? value : new Date(value);

  if (Number.isNaN(date.getTime())) {
    return new Date(0).toISOString();
  }

  const parts = operationalDayFormatter.formatToParts(date);
  const year = Number(parts.find((part) => part.type === "year")?.value);
  const month = Number(parts.find((part) => part.type === "month")?.value);
  const day = Number(parts.find((part) => part.type === "day")?.value);
  const midnightUtcMs = Date.UTC(year, month - 1, day, 0, 0, 0, 0);
  const offsetMinutes = getTimeZoneOffsetMinutes(new Date(midnightUtcMs));

  return new Date(midnightUtcMs - offsetMinutes * 60_000).toISOString();
}

function getTimeZoneOffsetMinutes(value: Date) {
  const timeZoneName = operationalOffsetFormatter
    .formatToParts(value)
    .find((part) => part.type === "timeZoneName")
    ?.value;

  if (!timeZoneName) {
    return 0;
  }

  const match = timeZoneName.match(/^GMT([+-])(\d{1,2})(?::(\d{2}))?$/);

  if (!match) {
    return 0;
  }

  const sign = match[1];
  const hours = Number(match[2]);
  const minutes = Number(match[3] ?? "0");
  const absoluteOffsetMinutes = hours * 60 + minutes;

  return sign === "-" ? -absoluteOffsetMinutes : absoluteOffsetMinutes;
}
