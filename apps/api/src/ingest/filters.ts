// Which postings CodeHired keeps: tech roles in the US or remote from the US. Company boards list
// every opening worldwide, so the ATS adapters run these rules before normalizing. They are
// keyword rules, tuned on real boards (#62).

import usStates from '@codehired/shared/us-states.json' with { type: 'json' }

// Two-letter code → name, shared with the web app's state filter
export const US_STATES: Readonly<Record<string, string>> = usStates

const STATE_BY_NAME = new Map(Object.entries(US_STATES).map(([code, name]) => [name.toLowerCase(), code]))

// Tech hubs that boards often write without a state: "San Francisco", "NYC", "Bay Area"
const CITY_STATES: Record<string, string> = {
  'san francisco': 'CA',
  'san francisco bay area': 'CA',
  'bay area': 'CA',
  sf: 'CA',
  'palo alto': 'CA',
  'mountain view': 'CA',
  'menlo park': 'CA',
  'san jose': 'CA',
  sunnyvale: 'CA',
  'los angeles': 'CA',
  'san diego': 'CA',
  'new york': 'NY',
  'new york city': 'NY',
  nyc: 'NY',
  seattle: 'WA',
  bellevue: 'WA',
  redmond: 'WA',
  austin: 'TX',
  dallas: 'TX',
  houston: 'TX',
  boston: 'MA',
  cambridge: 'MA',
  chicago: 'IL',
  denver: 'CO',
  boulder: 'CO',
  atlanta: 'GA',
  miami: 'FL',
  pittsburgh: 'PA',
  philadelphia: 'PA',
  'washington dc': 'DC',
  'washington d.c.': 'DC',
  'salt lake city': 'UT',
  phoenix: 'AZ'
}

// "US", "USA", "U.S." (upper case only, so the word "us" does not count) and "United States"
const US_CODE = /(?<![A-Za-z])(?:USA|US|U\.S\.(?:A\.)?)(?![A-Za-z])/g
const US_NAME = /\bunited states(?: of america)?\b/gi

function mentionsUsCountry (text: string) {
  // Global regexes keep their position between calls; `match` resets it
  return text.match(US_CODE) !== null || text.match(US_NAME) !== null
}

// "Multiple Locations", "United States and Canada", "Remote from the US", "Central - United States": not a city
const NOT_A_CITY = /\b(locations?|anywhere|multiple|various|select|nationwide|any|cities|states|region|and|friendly|from|the|in|your|home|central|(north|south)(east|west)|midwest|(east|west) coast)\b/i
const looksLikeCity = (text: string) => /^[\p{L} .'’-]{2,40}$/u.test(text) &&
  !NOT_A_CITY.test(text) && !NON_US.test(text) && !US_ELIGIBLE_REGION.test(text)

// Places that would otherwise look American: "Bengaluru, IN" reads as Indiana, "Remote - CA" as California
const NON_US = /\b(canada|toronto|vancouver|montr[eé]al|ottawa|calgary|ontario|qu[eé]bec|british columbia|mexico|brazil|argentina|colombia|united kingdom|uk|england|scotland|london|ireland|dublin|germany|berlin|munich|france|paris|spain|madrid|barcelona|portugal|lisbon|netherlands|amsterdam|poland|warsaw|switzerland|zurich|sweden|stockholm|denmark|copenhagen|europe|emea|apac|latam|india|bengaluru|bangalore|hyderabad|pune|chennai|mumbai|delhi|gurgaon|gurugram|noida|singapore|japan|tokyo|korea|seoul|china|beijing|shanghai|hong kong|taiwan|australia|sydney|melbourne|new zealand|israel|tel aviv|philippines|manila|vietnam|indonesia|uae|dubai|greece|romania|bucharest|norway|oslo|finland|helsinki|italy|milan|rome|austria|vienna|belgium|brussels|czech|prague|hungary|budapest|serbia|belgrade|ukraine|kyiv|turkey|istanbul|south africa|nigeria|egypt|kenya|chile|peru|costa rica|uruguay|thailand|malaysia|pakistan|saudi arabia|qatar|luxembourg|slovenia|estonia|lithuania|latvia|croatia|bulgaria)\b/i

// Remote roles open to more than the US, which US applicants can take
const US_ELIGIBLE_REGION = /\b(global|worldwide|anywhere|americas?|amer|namer|north america)\b/i

const WORKPLACE_WORDS = /\b(remote(?:[- ]friendly)?|hybrid|on-?site|in[- ]office|in[- ]person|hq|headquarters|office)\b/gi

// Two-letter codes that more often mean a country: Canada, India, Germany
const AMBIGUOUS_CODES = new Set(['CA', 'IN', 'DE'])

export interface UsPlace {
  city: string | null
  // Two-letter state code
  state: string | null
  // Null for a remote role open to a wider region that includes the US ("Remote, Global")
  country: 'US' | null
  remote: boolean
}

function stateCode (text: string) {
  const cleaned = text.replace(/\./g, '').trim()
  // Codes in upper case only: "in" is a word, "IN" is Indiana
  if (/^[A-Z]{2}$/.test(cleaned) && US_STATES[cleaned]) return cleaned
  return STATE_BY_NAME.get(cleaned.toLowerCase()) ?? null
}

// "Mountain View CA" → ["Mountain View", "CA"]
function splitTrailingCode (token: string) {
  const match = /^(.+?)\s+([A-Z]{2})$/.exec(token)
  return match && US_STATES[match[2]] ? [match[1], match[2]] : [token]
}

// The state and the city next to it: "Austin, TX", "WA - Seattle", "San Francisco - SF9"
function findStateAndCity (tokens: string[]): { state: string | null, city: string | null } {
  if (tokens.length === 0) return { state: null, city: null }
  // A list of cities, not a city and its state: "SF, New York, Seattle", "San Francisco, NY, Seattle"
  const firstCityState = CITY_STATES[tokens[0].toLowerCase()]
  if (firstCityState && (tokens.length > 2 || CITY_STATES[tokens[1]?.toLowerCase()])) {
    return { state: firstCityState, city: tokens[0] }
  }
  // A state after the city is the usual order, so look there first: "Washington, DC" is not in WA
  for (const index of [...tokens.keys()].slice(1).concat(0)) {
    const state = stateCode(tokens[index])
    if (!state) continue
    const city = index > 0 ? tokens[index - 1] : tokens[1] ?? null
    // "California, CA" has no city; "New York, NY" does
    return { state, city: city && stateCode(city) === state && !CITY_STATES[city.toLowerCase()] ? null : city }
  }
  const city = tokens.find((token) => CITY_STATES[token.toLowerCase()]) ?? tokens[0] ?? null
  return { state: city ? CITY_STATES[city.toLowerCase()] ?? null : null, city }
}

// One place: "Austin, TX", "San Francisco, California, United States", "Remote (US)", "New York, NY (HQ)"
function parsePlace (text: string, assumeUs: boolean): UsPlace | null {
  const mentionsUs = mentionsUsCountry(text)
  if (!mentionsUs && NON_US.test(text)) return null
  const remote = /\bremote\b/i.test(text)

  // Keep only the place name: drop notes in parentheses, the country and workplace words
  const tokens = text
    .replace(/\([^)]*\)/g, ' ')
    .replace(US_CODE, ' ')
    .replace(US_NAME, ' ')
    .replace(WORKPLACE_WORDS, ' ')
    .split(/,|\s[-–—]\s/)
    .map((token) => token.replace(/^[\s\-–—:]+|[\s\-–—:]+$/g, '').replace(/\s+/g, ' '))
    .filter(Boolean)
    .flatMap(splitTrailingCode)

  // A lone "CA" may well mean Canada
  const lone = tokens.length === 1 ? tokens[0].replace(/\./g, '') : null
  if (lone && AMBIGUOUS_CODES.has(lone) && !mentionsUs && !assumeUs) return null

  let { state, city } = findStateAndCity(tokens)
  // "New York" alone is the city, not the state
  if (tokens.length === 1 && CITY_STATES[tokens[0].toLowerCase()]) {
    city = tokens[0]
    state = CITY_STATES[tokens[0].toLowerCase()]
  }
  if (city && !looksLikeCity(city)) city = null

  if (state === null && !mentionsUs && !assumeUs) {
    // "Remote, Global", "Remote - Americas"
    return remote && US_ELIGIBLE_REGION.test(text) ? { city: null, state: null, country: null, remote } : null
  }
  return { city, state, country: 'US', remote }
}

// The first US place in a location string, which may list several: "SF / NYC", "Austin, TX; Remote".
// `assumeUs` is for sources that state the country separately (Lever's `country`, Ashby's address).
// Null when no place is in the US, or when nothing says so ("Remote" alone).
export function parseUsLocation (text: string | null | undefined, { assumeUs = false } = {}): UsPlace | null {
  if (!text) return null
  for (const segment of text.split(/\s*(?:;|\||\/|•|\bor\b)\s*/i)) {
    if (!segment.trim()) continue
    const place = parsePlace(segment, assumeUs)
    if (place) return place
  }
  return null
}

// "Austin, TX", "Maryland", "Remote (Seattle, WA)", "Remote (US)", "United States", "Remote"
export function formatUsLocation ({ city, state, country, remote }: UsPlace) {
  const place = city && state ? `${city}, ${state}` : city ?? (state ? US_STATES[state] : null)
  if (remote) return place ? `Remote (${place})` : country === 'US' ? 'Remote (US)' : 'Remote'
  return place ?? 'United States'
}

// Remote boards list only remote jobs. A job is kept when it is open to US-based applicants: the
// location names a US place or the US, or puts no limit at all ("", "Worldwide", "Anywhere").
const NO_RESTRICTION = /^\s*(remote|worldwide|anywhere|global)?\s*$/i

export function parseRemoteLocation (text: string | null | undefined): UsPlace | null {
  if (!text || NO_RESTRICTION.test(text)) return { city: null, state: null, country: null, remote: true }
  const place = parseUsLocation(text)
  return place ? { ...place, remote: true } : null
}

// A place that names a country or city outside the US and does not mention the US: "Portugal",
// "London, UK". Used to distrust other fields of the same posting that say otherwise.
export function isNonUsPlace (text: string | null | undefined) {
  return !!text && NON_US.test(text) && !mentionsUsCountry(text)
}

// Country names and codes the sources use for the US
export function isUsCountry (country: string | null | undefined) {
  return !!country && /^(us|usa|united states( of america)?)$/i.test(country.trim())
}

// The role nouns of the jobs CodeHired lists. Which engineers and scientists count is decided below.
const TECH_TITLE = /\b(engineer(s|ing)?|developer|programmer|sdet|devops|devsecops|sre|site reliability|architect|scientists?)\b/i

// Roles that only sit near engineering: never tech, whatever else the title says
const NON_TECH_TITLE = /\b(sales|solutions?|support|customer|field|account|accounting|finance|legal|counsel|recruit(er|ing)?|sourcer|talent|marketing|program manager|project manager|coordinator|assistant|technician|human resources|business partner)\b/i

// Words that make a title software work anywhere in it: "Firmware Engineer, Avionics",
// "Site Reliability Engineer, Data Center Infrastructure", "Senior Test Automation Engineer, Robot Platform"
const SOFTWARE_WORDS = /\b(software|firmware|embedded (software|systems|linux)|developers?|programmers?|sdet|engineer in test|qa|quality assurance|test automation|automation test|dev(sec)?ops|mlops|sre|site reliability|full[- ]?stack|front[- ]?end|back[- ]?end|machine learning|ml|deep learning|computer vision|nlp|llms?|genai|data scien\w*|perception|autonomy|compilers?|kernel|linux|distributed systems|kubernetes|cloud|release|sap|salesforce|servicenow|trust (and|&) safety)\b/i

// Words that make a title software work when they name the role itself, before the team or the
// program: "Embedded Security Engineer" and "Data Engineer, Manufacturing", but not
// "Automation and Controls Engineer, AI Satellites" or "Thermal Engineer, AI / HPC Data Centers"
const SOFTWARE_ROLE_WORDS = /\b(data(?! cent(er|re)s?\b)|databases?|analytics|ai|security|cyber\s?security|platform|infrastructure|network|web|mobile|ios|android|hpc|high performance computing)\b/i
// "IT Systems Engineer", anywhere in the title; upper case only, so it is not the word "it"
const IT_ROLE = /\bIT\b/
const TEAM_OR_PROGRAM = /,|\(|\[|\||:|\s[-–—]\s/

// The other kinds of engineering, which hardware, aerospace, industrial and pharma employers list
// in the hundreds: "Fluids Engineer (Starship)", "Supplier Quality Engineer", "Sr EMC Engineer"
const OTHER_ENGINEERING = new RegExp(String.raw`\b(` + [
  // Disciplines
  'mechanical', 'electrical', 'manufacturing', 'hardware', 'civil', 'structural', 'structures', 'materials', 'composites',
  'mechatronics', 'chemical', 'industrial', 'process', 'facilities', 'construction', 'environmental', 'nuclear',
  'biomedical', 'aerospace', 'automotive', 'propulsion', 'avionics', 'thermal', 'optical', 'optics', 'photonics',
  'fluids?', 'loads', 'dynamics', 'trajectory', 'gnc', 'guidance', 'propellant', 'launch', 'payload', 'rocket',
  'spacecraft', 'satellites?', 'weapons', 'energetics', 'radar', 'antennas?', 'rf', 'emc', 'electromagnetic',
  'signal integrity', 'power', 'plant', 'energy', 'solar', 'battery', 'cells?', 'motors?', 'sensors?', 'hvac', 'piping',
  'cryogenic', 'vacuum', 'hydraulics?', 'acoustics?', 'aerodynamics', 'aero', 'flight sciences', 'airworthiness',
  'aircraft', 'turbomachinery', 'chassis', 'steering', 'braking', 'actuation', 'interior', 'electromechanical',
  'instrumentation', 'radiation', 'low observables', 'explosives?', 'warheads?', 'mission', 'telecommunications',
  'fiber', 'water', 'mep', 'building systems', 'logistics', 'industrialization', 'commissioning', 'harness', 'ewis',
  'mechanisms', 'mass properties', 'flight performance', 'nvh', 'vibration', 'homologation', 'vehicle attributes',
  'aviation', 'certification', 'fire protection', 'pipeline', 'lng', 'lift', 'transmission', 'drug', 'sterile',
  'body', 'closures?', 'chief engineer', 'engine systems', 'dynamic environments', 'copv', 'tires?', 'product design',
  // Chips and boards
  'analog', 'asic', 'fpga', 'pcb', 'soc', 'silicon', 'semiconductors?', 'mmic', 'rfic', 'circuits?', 'electronics?',
  'devices?', 'filters?', 'racks?', 'microelectronics', 'pdk', 'eee', 'failure analysis', 'components?',
  'digital design', 'physical design', 'design verification', 'chip design engineer', 'wafers?', '(nano)?fabrication',
  // Building, testing and running physical things
  'systems? engineer(s|ing)?', 'integration', 'test', 'testing', 'validation', 'verification', 'controls?',
  'automation', 'quality', 'reliability', 'calibration', 'safety', 'compliance', 'regulatory', 'supplier',
  'sourcing', 'supply chain', 'build', 'tooling', 'project', 'factory', 'weld', 'welding', 'nde', 'ndt', 'machining', 'additive',
  'assembly', 'packaging', 'metrology', 'inspection', 'equipment', 'maintenance', 'repair', 'shift', 'operations',
  'applications engineer(s|ing)?', 'material flow', 'design criteria', 'configuration design', 'dfm', 'dfa', 'npi', 'mrb',
  'bom', 'qms', 'sustain(ing|ment)', 'procurement', 'cost', 'recovery'
].join('|') + String.raw`)\b`, 'i')

// Scientists in a lab, not at a computer: "Principal Research Scientist II" at a drug maker,
// "Research Scientist – Molecular Diagnostics". The departments may name the industry.
const LAB_SCIENCE = /\b(pharma\w*|bio\w*|chem\w*|molecular|drugs?|clinical|diagnostics?|immun\w*|oncolog\w*|toxicolog\w*|genetics?|cells?|proteins?|antibod\w*|assays?|vaccines?|formulation|analytical|medicinal|neuroscience|pathology|materials?|polymers?|food|agri\w*|life sciences?)\b/i

// What the title says the work is, for a title with a tech role noun
function titleIsSoftware (title: string, departments: ReadonlyArray<string | null | undefined>) {
  const role = title.split(TEAM_OR_PROGRAM)[0]
  if (SOFTWARE_WORDS.test(title) || IT_ROLE.test(title) || SOFTWARE_ROLE_WORDS.test(role)) return true
  // "Data Scientist" is caught above; "Research Scientist" is tech unless it is lab science
  if (/\bscientists?\b/i.test(title)) {
    return /\b(research|applied|decision|computational|quantitative) scientists?\b/i.test(title) &&
      ![title, ...departments].some((text) => text && LAB_SCIENCE.test(text))
  }
  return !OTHER_ENGINEERING.test(title)
}

const NON_TECH_DEPARTMENT = /\b(sales|marketing|customer|support|recruiting|talent|people|legal|finance|g&a)\b/i

// Analysts (#226). "Analyst" alone is not tech: most analysts on job boards are financial, credit,
// sales or compliance analysts. An analyst is kept when the words that say what it analyzes are
// tech: "Business Systems Analyst", "Customer Data Analyst", "SOC Analyst", "Salesforce Analyst".
const ANALYST = /\banalysts?\b/i

// What a tech analyst works on. "Data center" is a building, "Industrial Security" is a facility
// clearance, and "Product" counts only right before "(Data) Analyst": "Product Analyst". Too vague
// alone, so left out: "Technical" ("Technical Accounting"), "Platform" ("Platform Integrity"),
// "Threat" ("Insider Threat", "Gaming Threat Intelligence").
const TECH_ANALYST_WORDS = new RegExp(String.raw`\b(` + [
  'data(?! cent(er|re)s?\\b)', 'analytics', 'business intelligence', 'bi', 'systems?', 'information technology',
  'technology', 'technical business', 'software', 'applications?', 'qa', 'quality assurance', 'test(ing)?',
  '(?<!(national|homeland|social|physical|food|industrial|personnel) )security', 'cyber\\s?security', 'cyber', 'soc',
  'infosec', 'threat (detection|hunting)', 'vulnerability', 'siem', 'incident response', 'identity (and|&) access', 'iam',
  'network', 'databases?', 'cloud', 'infrastructure', 'integrations?', 'salesforce', 'servicenow', 'sap', 'workday',
  'erp', 'crm', 'hris', 'netsuite', 'oracle', 'epic', 'sql', 'etl', 'ai', 'machine learning', 'ml', 'devops',
  'product(?= (data )?analysts?\\b)'
].join('|') + String.raw`)\b`, 'i')

// The analysts that stay out: financial, credit, sales, compliance, fraud, risk, help desk...
const NON_TECH_ANALYST_WORDS = String.raw`financial|finance|fp&a|accounting|treasury|tax|revenue|credit|investment|equity|research|pricing|budget|sales|marketing|fraud|risk|claims|underwriting|policy|compliance|audit|sox|controls|support|help ?desk|service desk`
const NON_TECH_ANALYST_SUBJECT = new RegExp(String.raw`\b(${NON_TECH_ANALYST_WORDS})\b`, 'i')
// The word right before "Analyst" says what the analyst is: "IT Financial Analyst" is a financial
// analyst, "Finance Systems Analyst" a systems analyst. Likewise the last word of a team:
// "Analyst, IT Finance" works in finance.
const NON_TECH_ANALYST_HEAD = new RegExp(String.raw`\b(${NON_TECH_ANALYST_WORDS})\s*$`, 'i')

// Never tech, whatever else the title says: Bank Secrecy Act and anti-money-laundering compliance
// ("BSA/AML Analyst"), coordinators, hardware test and evaluation, and the people who brief industry analysts
const NON_TECH_ANALYST = /\b(aml|anti[- ]money|bank secrecy|kyc|sanctions|coordinator|assistant|test (&|and) evaluation|analyst relations)\b/i
// "BSA" is the Bank Secrecy Act unless the title spells out Business Systems Analyst
const BSA = /\bbsa\b/i

// Seniority, levels and "Business", which say nothing about the subject: "Senior Analyst II",
// "Business Analyst". A bare analyst is judged by the team named after it, or by its departments.
const ANALYST_FILLER = /\b(senior|sr|junior|jr|lead|principal|staff|associate|entry[- ]level|intern(ship)?|business|[ivx]+|\d+)\b|[.&/-]/gi

// Departments that make a bare analyst a tech analyst: "Business Analyst" in "Information Technology"
const TECH_DEPARTMENT = /\b(engineering|information technology|technology|data|analytics|business intelligence)\b/i

// Subjects that hold even next to a finance or sales word: "Finance Systems", "Fraud Data", "Sales CRM"
const SYSTEMS_HEAD = /\b(systems?|data|business intelligence|bi|applications?|integrations?|erp|crm|hris|salesforce|servicenow|sap|workday|netsuite|oracle)$/i

// A qualifier or a team that makes an analyst tech: "Finance Systems", "IT Business", but not
// "IT Finance", "Controls Testing IT" or "Strategic Finance & Analytics"
function isTechPhrase (phrase: string) {
  if (!TECH_ANALYST_WORDS.test(phrase) && !IT_ROLE.test(phrase)) return false
  const core = phrase.replace(ANALYST_FILLER, ' ').replace(/[()]/g, ' ').replace(/\s+/g, ' ').trim()
  if (NON_TECH_ANALYST_HEAD.test(core)) return false
  return !NON_TECH_ANALYST_SUBJECT.test(core) || SYSTEMS_HEAD.test(core)
}

// QA and test analysts in a support department audit calls, not software
const WEAK_ANALYST_SUBJECT = /^(qa|quality assurance|test(ing)?)$/i

function isTechAnalyst (title: string, departments: ReadonlyArray<string | null | undefined>) {
  if (!ANALYST.test(title) || NON_TECH_ANALYST.test(title)) return false
  if (BSA.test(title) && !/\bbusiness systems analyst/i.test(title)) return false

  // The part of the title that names the analyst, and the teams after it
  const parts = title.split(TEAM_OR_PROGRAM).map((part) => part.trim())
  const index = parts.findIndex((part) => ANALYST.test(part))
  const qualifier = parts[index].split(ANALYST)[0].trim()
  const teams = parts.slice(index + 1).filter(Boolean)
  const departmentNames = departments.filter((department): department is string => !!department)

  // "Customer Data Analyst", "Salesforce Analyst", "Product Analyst", but not "Marketing Analyst"
  const subject = qualifier.replace(ANALYST_FILLER, ' ').replace(/\s+/g, ' ').trim()
  if (subject) {
    if (!isTechPhrase(/\bproduct$/i.test(qualifier) ? `${qualifier} analyst` : qualifier)) return false
    // "Salesforce Analyst" in Sales Operations is a systems analyst; a QA analyst in Support is not
    return !WEAK_ANALYST_SUBJECT.test(subject) || !departmentNames.some((department) => NON_TECH_DEPARTMENT.test(department))
  }

  // "Senior Analyst, Business Systems", "Business Analyst - Salesforce", "Business Analyst" in IT,
  // but not "Business Analyst - Finance" or "Analyst, FP&A - Technology"
  if (teams.some((team) => NON_TECH_ANALYST_SUBJECT.test(team) && !isTechPhrase(team))) return false
  return teams.some(isTechPhrase) || departmentNames.some((department) => TECH_DEPARTMENT.test(department) || IT_ROLE.test(department))
}

// A software or data role, judged from the title and, when given, the departments
export function isTechRole ({ title, departments = [] }: { title: string, departments?: ReadonlyArray<string | null | undefined> }) {
  // "Software Engineer, Ads Solutions" is a software engineer, wherever the team sits
  if (/\bsoftware (engineer|developer)/i.test(title) && !/\bsales\b/i.test(title)) return true
  if (isEngineeringRole(title, departments)) return true
  return isTechAnalyst(title, departments)
}

function isEngineeringRole (title: string, departments: ReadonlyArray<string | null | undefined>) {
  if (!TECH_TITLE.test(title) || NON_TECH_TITLE.test(title) || !titleIsSoftware(title, departments)) return false
  // "Engineer" in Sales is a sales engineer, whatever the title says; "Software Engineer" is not
  const inNonTechDepartment = departments.some((department) => department && NON_TECH_DEPARTMENT.test(department))
  return !inNonTechDepartment || /\bsoftware\b/i.test(title)
}
