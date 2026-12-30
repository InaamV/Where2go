#!/usr/bin/env python3
"""Met à jour events.json, sans IA ni dépendance.

events-manuels.json (tes ajouts, prioritaires) + API publique de Malaysia4U -> events.json
Les coordonnées des lieux viennent de Nominatim et sont gardées dans lieux.json.
"""
import json
import re
import ssl
import sys
import time
import unicodedata
import urllib.parse
import urllib.request
from datetime import datetime, timedelta, timezone
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent
MANUAL, OUTPUT, VENUES = ROOT / "events-manuels.json", ROOT / "events.json", ROOT / "lieux.json"
API = "https://events.malaysia4u.com/api/events"
NOMINATIM = "https://nominatim.openstreetmap.org/search"
AGENT = "events-updater/1.0"
MYT = timezone(timedelta(hours=8))

REGIONS = {"Kuala Lumpur", "Selangor", "Putrajaya"}
VIEWBOX = "101.2,3.6,102.0,2.55"  # Vallée de Klang, Putrajaya et Sepang
DAYS_AHEAD = 90
MAX_GEOCODING = 45  # requêtes par exécution, une par seconde
MIN_API_EVENTS = 200  # en dessous, la réponse est jugée anormale

CATEGORIES = {
    "music": ("musique", "Concert"),
    "sports": ("sport", "Sport"),
    "arts": ("création", "Arts"),
    "workshop": ("création", "Atelier"),
}
AUTO = re.compile(r"\b(autoshow|auto show|motor show|car meet|car show|drift(ing)?|jdm|supercars?|motorsports?|track ?day|time attack|kereta klasik|classic cars?)\b", re.I)
MARKET = re.compile(r"\b(market|bazaar|handmade|craft|artisan)\b|市集", re.I)
CREATIVE = re.compile(r"\b(watercolou?r|sketch(ing)?|pottery|ceramics?|clay|painting|procreate|embroidery|crochet|printmaking|calligraphy)\b", re.I)
SPORT = re.compile(r"\b(run|marathon|kickboxing|zumba|pound|fitness|karate|badminton)\b", re.I)
# Contenu professionnel ou hors sujet que les sources rangent parfois en « workshop » ou « sports ».
EXCLUDE = re.compile(r"\b(seminar|webinar|ISO|IEC|engineering|laborator(y|ies)|chemical|chemists|measurement|AI|n8n|invest(ing|ment)?|tax|employer|startup|entrepreneurs?|compliance|course|courses|mandarin class|genogram|speech craft|admission|rental|actors gym)\b", re.I)
EXCLUDED_SOURCES = {"iem", "ikm", "fmm", "umevent", "dermadarah", "eventseye"}
LOCALITIES = {"kuala lumpur", "selangor", "petaling jaya", "shah alam", "putrajaya", "cyberjaya", "klang", "gombak", "subang jaya", "malaysia"}
# Grandes salles que Nominatim ne reconnaît pas sous leur nom courant.
KNOWN_VENUES = {
    "klpac": [3.18514, 101.68636],
    "pjpac": [3.15064, 101.61537],
    "dpac": [3.16677, 101.61231],
    "titiwangsa lake": [3.17783, 101.70692],
    "muzium negara": [3.1371, 101.68738],
}
STOPWORDS = {"the", "and", "in", "at", "of", "kuala", "lumpur", "kl", "malaysia", "live", "tour", "concert", "world", "2026", "2027", "edition", "contre", "fc"}


# Le Python de python.org sur macOS arrive sans certificats : on prend alors ceux du système.
TLS = ssl.create_default_context()
if not TLS.get_ca_certs() and Path("/etc/ssl/cert.pem").exists():
    TLS.load_verify_locations("/etc/ssl/cert.pem")


def get_json(url, timeout=30):
    request = urllib.request.Request(url, headers={"User-Agent": AGENT, "Accept": "application/json"})
    with urllib.request.urlopen(request, timeout=timeout, context=TLS) as response:
        return json.load(response)


def read(path, default):
    return json.loads(path.read_text("utf-8")) if path.exists() else default


def clean(text, limit):
    text = " ".join(str(text or "").split())
    return text if len(text) <= limit else text[: limit - 1].rstrip() + "…"


def tokens(name):
    text = unicodedata.normalize("NFKD", name.lower())
    return {w for w in re.findall(r"\w+", text) if w not in STOPWORDS and len(w) > 1}


def categorize(raw):
    title = raw["title"]
    if raw.get("source") in EXCLUDED_SOURCES:
        return None
    if AUTO.search(title):
        return "auto", "Auto"
    if EXCLUDE.search(title):
        return None
    if raw["category"] in ("arts", "workshop") and SPORT.search(title):
        return "sport", "Sport"
    if raw["category"] == "festival" and MARKET.search(title):
        return "création", "Marché"
    if raw["category"] in ("other", "sports") and CREATIVE.search(title):
        return "création", "Atelier"
    return CATEGORIES.get(raw["category"])


def parse_dates(raw):
    """Renvoie (début, fin) au format de l'appli, ou None si la date est inutilisable."""
    match = re.fullmatch(r"(\d{4}-\d\d-\d\d)(?:T(\d\d:\d\d)(?::\d\d)?(Z)?)?", raw.get("start_date") or "")
    if not match:
        return None
    day, hour, utc = match.groups()
    end = (raw.get("end_date") or "")[:10]
    if end and end < day:
        return None
    if end > day:
        return day, end
    # « T00:00:00Z » signifie que la source ne connaît pas l'heure.
    return (f"{day}T{hour}+08:00", None) if hour and not utc and hour != "00:00" else (day, None)


def convert(raw, today, last_day):
    kind, dates = categorize(raw), parse_dates(raw)
    url, venue = raw.get("primary_url") or raw.get("source_url") or "", clean(raw.get("venue_name"), 90)
    if not kind or not dates or not venue or raw.get("city") not in REGIONS or not re.match(r"https?://", url):
        return None
    start, end = dates
    if (end or start[:10]) < today or start[:10] > last_day:
        return None
    event = {"category": kind[0], "name": clean(raw["title"], 110), "type": kind[1], "start": start}
    if end:
        event["end"] = end
    event.update(venue=venue, source=url)
    if raw.get("price_info"):
        event["note"] = clean(raw["price_info"], 80)
    return event


def last(event):
    return event.get("end", event["start"])[:10]


def same_event(a, b):
    if a["category"] != b["category"] or a["start"][:10] > last(b) or b["start"][:10] > last(a):
        return False
    first, second = tokens(a["name"]), tokens(b["name"])
    return bool(first and second) and len(first & second) / min(len(first), len(second)) >= 0.55


def merge(manual, found):
    """Garde les ajouts manuels, puis la prochaine date de chaque événement répété."""
    known = {u for e in manual for u in (e.get("source"), e.get("signup"), e.get("post")) if u}
    kept, series = [], {}
    for event in sorted(found, key=lambda e: e["start"]):
        key = (event["name"].lower(), event["venue"].lower())
        if key in series:
            if event["start"][:10] > last(series[key]):
                series[key]["repeats"] = True
            continue
        if event["source"] in known or any(same_event(event, other) for other in manual + kept):
            continue
        series[key] = event
        kept.append(event)
    return kept


def venue_queries(name):
    """Nom complet, puis sans parenthèses ni ville. On ne raccourcit pas plus : un point faux est pire qu'aucun."""
    short = re.sub(r"\s*\([^)]*\)?", "", name)
    parts = [p.strip() for p in short.split(",")]
    while len(parts) > 1 and parts[-1].lower() in LOCALITIES:
        parts.pop()
    return list(dict.fromkeys([name, ", ".join(parts)]))


def geocode(events, venues):
    budget, failures = MAX_GEOCODING, 0
    for event in events:
        name = event["venue"]
        known = next((point for alias, point in KNOWN_VENUES.items() if alias in name.lower()), None)
        if known:
            venues[name] = known
        elif name not in venues:
            for query in venue_queries(name):
                if budget <= 0 or failures >= 3:
                    break
                budget -= 1
                params = {"q": query, "format": "json", "limit": 1, "countrycodes": "my", "viewbox": VIEWBOX, "bounded": 1}
                try:
                    results = get_json(f"{NOMINATIM}?{urllib.parse.urlencode(params)}", 10)
                except (OSError, ValueError) as error:
                    print(f"Nominatim indisponible : {error}", file=sys.stderr)
                    failures += 1
                    break
                finally:
                    time.sleep(1.1)
                venues[name] = [round(float(results[0]["lat"]), 5), round(float(results[0]["lon"]), 5)] if results else None
                if results:
                    break
        if venues.get(name):
            event["lat"], event["lon"] = venues[name]
            event["approx"] = True


def write(path, data):
    temporary = path.with_suffix(".tmp")
    temporary.write_text(data, "utf-8")
    temporary.replace(path)


def main():
    now = datetime.now(MYT)
    today, last_day = now.date().isoformat(), (now.date() + timedelta(days=DAYS_AHEAD)).isoformat()
    manual = [e for e in read(MANUAL, []) if last(e) >= (now.date() - timedelta(days=1)).isoformat()]
    raw = get_json(API)["events"]
    if len(raw) < MIN_API_EVENTS:
        sys.exit(f"Réponse anormale ({len(raw)} événements) : events.json n'est pas modifié.")
    found = merge(manual, [e for e in (convert(r, today, last_day) for r in raw) if e])
    if not found:
        sys.exit("Aucun événement reconnu, le format a peut-être changé : events.json n'est pas modifié.")
    venues = read(VENUES, {})
    geocode(found, venues)
    events = sorted(manual + found, key=lambda e: (e["start"], e["name"]))
    lines = ",\n".join("  " + json.dumps(e, ensure_ascii=False) for e in events)
    write(OUTPUT, f'{{"updated": "{now.isoformat(timespec="minutes")}", "events": [\n{lines}\n]}}\n')
    write(VENUES, json.dumps(venues, ensure_ascii=False, indent=0, sort_keys=True) + "\n")
    counts = {c: sum(e["category"] == c for e in events) for c in ("auto", "musique", "création", "sport")}
    print(f"{len(events)} événements ({len(manual)} manuels) : {counts}, {sum('lat' not in e for e in events)} sans position")


if __name__ == "__main__":
    main()
