import assert from 'node:assert/strict'
import { describe, test } from 'node:test'
import { formatUsLocation, isNonUsPlace, isTechRole, isUsCountry, parseUsLocation } from '../src/ingest/filters.js'
import { usdYearlySalary } from '../src/ingest/normalize.js'

describe('parseUsLocation', () => {
  const cases: Array<[string, ReturnType<typeof parseUsLocation>]> = [
    ['Austin, TX', { city: 'Austin', state: 'TX', country: 'US', remote: false }],
    ['San Francisco, California, United States', { city: 'San Francisco', state: 'CA', country: 'US', remote: false }],
    ['New York, NY (HQ)', { city: 'New York', state: 'NY', country: 'US', remote: false }],
    ['Washington, D.C.', { city: 'Washington', state: 'DC', country: 'US', remote: false }],
    ['WA - Seattle', { city: 'Seattle', state: 'WA', country: 'US', remote: false }],
    ['Mountain View CA', { city: 'Mountain View', state: 'CA', country: 'US', remote: false }],
    ['San Francisco Bay Area', { city: 'San Francisco Bay Area', state: 'CA', country: 'US', remote: false }],
    ['NYC', { city: 'NYC', state: 'NY', country: 'US', remote: false }],
    ['SF, New York, Seattle', { city: 'SF', state: 'CA', country: 'US', remote: false }],
    ['Remote (US)', { city: null, state: null, country: 'US', remote: true }],
    ['Remote - United States', { city: null, state: null, country: 'US', remote: true }],
    ['Remote-Friendly, United States', { city: null, state: null, country: 'US', remote: true }],
    ['Remote from the US', { city: null, state: null, country: 'US', remote: true }],
    ['Remote - Colorado', { city: null, state: 'CO', country: 'US', remote: true }],
    ['Hybrid - Denver, CO', { city: 'Denver', state: 'CO', country: 'US', remote: false }],
    ['United States', { city: null, state: null, country: 'US', remote: false }],
    ['Remote, Global', { city: null, state: null, country: null, remote: true }],
    ['London, UK; Austin, TX', { city: 'Austin', state: 'TX', country: 'US', remote: false }],
    ['San Francisco Bay Area or Remote (U.S.)', { city: 'San Francisco Bay Area', state: 'CA', country: 'US', remote: false }]
  ]
  for (const [text, expected] of cases) {
    test(`"${text}"`, () => {
      assert.deepEqual(parseUsLocation(text), expected)
    })
  }

  test('rejects places outside the US, and places nothing says are in the US', () => {
    for (const text of ['London, UK', 'Toronto, CA', 'Remote - CA', 'Bengaluru, IN', 'Remote Canada', 'Remote', 'Europe', 'Berlin', '', null]) {
      assert.equal(parseUsLocation(text), null, String(text))
    }
  })

  test('trusts the source when it gives the country separately', () => {
    assert.deepEqual(parseUsLocation('Remote', { assumeUs: true }), { city: null, state: null, country: 'US', remote: true })
    assert.deepEqual(parseUsLocation('Boise', { assumeUs: true }), { city: 'Boise', state: null, country: 'US', remote: false })
  })
})

describe('formatUsLocation', () => {
  test('names the place the way the job cards show it', () => {
    const place = { city: null, state: null, country: 'US' as const, remote: false }
    assert.equal(formatUsLocation({ ...place, city: 'Austin', state: 'TX' }), 'Austin, TX')
    assert.equal(formatUsLocation({ ...place, state: 'MD' }), 'Maryland')
    assert.equal(formatUsLocation({ ...place, city: 'Seattle', state: 'WA', remote: true }), 'Remote (Seattle, WA)')
    assert.equal(formatUsLocation({ ...place, remote: true }), 'Remote (US)')
    assert.equal(formatUsLocation(place), 'United States')
    assert.equal(formatUsLocation({ ...place, country: null, remote: true }), 'Remote')
  })
})

test('isNonUsPlace spots places abroad unless the US is named too', () => {
  for (const text of ['Portugal', 'London, UK', 'Remote - Norway', 'Bengaluru']) assert.equal(isNonUsPlace(text), true, text)
  for (const text of ['Austin, TX', 'Remote', 'US or Canada', '', null]) assert.equal(isNonUsPlace(text), false, String(text))
})

test('isUsCountry accepts the spellings the sources use', () => {
  for (const country of ['US', 'us', 'USA', 'United States', 'United States of America']) assert.equal(isUsCountry(country), true, country)
  for (const country of ['GB', 'Canada', 'European Union', '', null, undefined]) assert.equal(isUsCountry(country), false, String(country))
})

describe('isTechRole', () => {
  test('keeps software, data and infrastructure roles', () => {
    for (const title of [
      'Senior Software Engineer', 'Frontend Developer', 'Staff Site Reliability Engineer', 'Data Scientist, Growth',
      'Machine Learning Engineer', 'Engineering Manager, Payments', 'QA/DevOps Engineer', 'Security Engineer, Cloud',
      'Software Engineer, Ads Solutions Engineering'
    ]) {
      assert.equal(isTechRole({ title }), true, title)
    }
  })

  test('drops roles that only sit near engineering, and other kinds of engineering', () => {
    for (const title of [
      'Account Executive', 'Senior Sales Engineer', 'Solutions Engineer', 'Technical Support Engineer',
      'Engineering Recruiter', 'Mechanical Engineer', 'Body Structures Engineer', 'Product Manager', 'Legal Engineer'
    ]) {
      assert.equal(isTechRole({ title }), false, title)
    }
  })

  // Titles from the SpaceX, Anduril, Bosch and AbbVie boards (#62)
  test('drops the non-software engineering roles of hardware, industrial and pharma employers', () => {
    for (const title of [
      'Fluids Engineer (Starship)', 'Build Engineer, COPVS', 'Sr. Launch Engineer, Propellant Generation',
      'Sr. Power Plant Engineer', 'Sr. Environmental Engineer', 'Sr. Trajectory Analysis Engineer', 'Sr EMC Engineer',
      'Senior Controls Engineer', 'Supplier Quality Engineer', 'Reliability Engineer', 'Application Calibration Engineer',
      'Project Engineer', 'Shift Technical Engineer', 'Senior Scientist I, Engineering', 'Integration & Test Engineer (Falcon)',
      'Staff Systems Engineer, Air Vehicle Systems', 'Automation and Controls Engineer, AI Satellites (Starmind)',
      'Senior Thermal Engineer, Expeditionary AI / HPC Data Centers', 'Sr. Data Center Safety Engineer (AI Supercomputer)',
      'GNC Engineer, ADCS (Starlink)', 'Staff PCB Design Engineer', 'Automation Engineer', 'Test Engineer',
      // Relativity Space, Skydio, Continental and Western Digital (#36)
      'Senior Weld Engineer', 'Senior NDE Engineer', 'Staff COPV Engineer', 'Staff Engine Systems Development Engineer',
      'Lead, Dynamic Environments Engineering', 'Senior Product Design Engineer',
      '2027 Internship – Tire Engineering & Product Development (Hoosier Racing Tire)',
      'Quantum Compute Nanofabrication Engineer', 'Chief Memory Chip Design Engineer & Architect',
      'HR Business Partner– Product and Engineering', 'Director, Human Resources Business Partner - Engineering and Product'
    ]) {
      assert.equal(isTechRole({ title }), false, title)
    }
  })

  test('keeps the software roles of the same employers, whatever team or program they sit in', () => {
    for (const title of [
      'Software Engineer, High Performance Computing', 'Site Reliability Engineer, Kubernetes Platform (Starshield)',
      'Embedded Security Engineer', 'Firmware Engineer, Avionics', 'Flight Software Engineer (Dragon)',
      'Senior Firmware Engineer, Manufacturing Test', 'Hardware Test Automation Engineer', 'Data Engineer, Manufacturing',
      'Sr. Full Stack Engineer, Manufacturing Systems', 'Machine Learning Engineer, Simulation Realism',
      'Sr. High Performance Computing (HPC) Systems Engineer', 'IT Network Infrastructure Engineer, Data Centers',
      'Embedded Systems Engineer', 'Software Quality Engineer', 'QA Engineer, Payments', 'Platform Engineer, Starlink',
      'Data Scientist, Hardware Reliability (Starlink)', 'Senior Data Center Site Reliability Engineer',
      'Senior Robotics Software Engineer, Grinding', 'Staff HIL Engineer', 'Senior Software Engineer, Hardware In Loop (HIL)',
      'Autonomy Engineer - Deep Learning Model Acceleration', 'Senior Manager, Servo Firmware Engineering',
      'Senior Flight Test Engineer - Software Automation', 'Senior Data & Control Systems Engineer',
      'Research Engineer, Chip Design RL', 'Research Engineer, AI for Chip Design'
    ]) {
      assert.equal(isTechRole({ title }), true, title)
    }
  })

  test('keeps a research scientist unless the title or the departments name a lab science', () => {
    assert.equal(isTechRole({ title: 'Research Scientist, Foundation Models' }), true)
    assert.equal(isTechRole({ title: 'Applied Scientist', departments: ['Research'] }), true)
    assert.equal(isTechRole({ title: 'Machine Learning Research Scientist, Planning', departments: ['Pharmaceuticals'] }), true)
    assert.equal(isTechRole({ title: 'Principal Research Scientist I, Foundational Data Science Lead', departments: ['Pharmaceuticals'] }), true)
    assert.equal(isTechRole({ title: 'Principal Research Scientist II', departments: ['Research', 'Pharmaceuticals'] }), false)
    assert.equal(isTechRole({ title: 'Research Scientist – Molecular Diagnostics' }), false)
    assert.equal(isTechRole({ title: 'Principal Research Scientist I, In Vivo Antibody Discovery' }), false)
    assert.equal(isTechRole({ title: 'Clinical Scientist' }), false)
  })

  test('drops an engineer in a sales department', () => {
    assert.equal(isTechRole({ title: 'Partner Engineer', departments: ['Sales'] }), false)
    assert.equal(isTechRole({ title: 'Partner Engineer', departments: ['Engineering', null] }), true)
  })

  // #226: analysts whose subject is systems, data, BI, QA, security or a business platform
  test('keeps the tech analysts', () => {
    for (const title of [
      'Business Systems Analyst', 'Business Systems Analyst (BSA)', 'Sr. Business Systems Analyst - ERP', 'Systems Analyst II',
      'IT Business Analyst', 'Technical Business Analyst', 'Senior IT Systems Analyst', 'Clinical Applications Analyst',
      'Data Analyst', 'Senior Data Analyst', 'Associate Data Analyst (Remote)', 'Analytics Analyst', 'Product Analyst',
      'Senior Product Data Analyst', 'Business Intelligence Analyst', 'Sr. Business Intelligence (BI) Analyst', 'BI Analyst III',
      'QA Analyst', 'Test Analyst', 'Software Test Analyst', 'Quality Assurance Analyst',
      'Security Analyst', 'Cybersecurity Analyst', 'SOC Analyst, Tier 2', 'Information Security Analyst',
      'Security Operations Center (SOC) Analyst', 'Cyber Threat Intelligence Analyst', 'Identity & Access Management Analyst',
      'Salesforce Analyst', 'ServiceNow Business Analyst', 'SAP Analyst', 'Workday HCM Analyst', 'ERP Systems Analyst',
      'CRM Analyst', 'HRIS Analyst', 'NetSuite Business Systems Analyst', 'Data Governance Analyst', 'Network Analyst',
      'Lead Data Quality Analyst', 'People Analytics Analyst', 'Technology Analyst',
      // The subject outweighs a finance, sales or customer word around it
      'Business Systems Analyst, Finance Systems', 'Finance Systems Analyst', 'Salesforce Analyst, Sales Operations',
      'Customer Data Analyst', 'Marketing Data Analyst', 'Data Analyst, Customer Support', 'Fraud Data Analyst',
      // A bare analyst named by its team
      'Senior Analyst, Business Systems', 'Analyst, Data & Analytics', 'Business Analyst - Salesforce',
      'Business Analyst, Data Platform', 'Analyst II, Business Intelligence',
      // Live boards, December 2026
      'Inventory Control Systems Analyst', 'User Acceptance Testing Analyst', 'Staff Workday HRIS Technical Analyst',
      'Security Analyst (Threat Detection)', 'Senior Oracle ERP Functional Analyst, Supply Chain', 'Trading Systems Analyst',
      'Manufacturing Execution System Analyst', 'Staff Business System Analyst, FP&A', 'Senior Financial Systems Analyst',
      'Sr. Security Analyst, Third Party Risk Management', 'Lead Incident Responder/SOC Analyst (US, FedRAMP and Commercial)'
    ]) {
      assert.equal(isTechRole({ title }), true, title)
    }
  })

  test('drops analysts that are not tech, whatever the team around them', () => {
    for (const title of [
      'Analyst', 'Senior Analyst II', 'Financial Analyst', 'Senior Financial Analyst - Technology', 'IT Financial Analyst',
      'Credit Analyst', 'Credit Risk Analyst', 'Investment Analyst', 'Equity Research Analyst', 'Sales Analyst',
      'Sales Operations Analyst', 'Marketing Analyst', 'Product Marketing Analyst', 'Pricing Analyst', 'Budget Analyst',
      'Operations Analyst', 'Supply Chain Analyst', 'HR Analyst', 'Compliance Analyst', 'BSA/AML Analyst', 'BSA Analyst',
      'AML Investigations Analyst', 'KYC Analyst', 'Sanctions Data Analyst', 'Fraud Analyst', 'Risk Analyst',
      'Claims Analyst', 'Underwriting Analyst', 'Policy Analyst', 'Research Analyst', 'Quantitative Analyst',
      'Treasury Analyst', 'Tax Analyst', 'Revenue Analyst', 'FP&A Analyst', 'Cyber Risk Analyst', 'IT Audit Analyst',
      'National Security Analyst', 'Data Center Operations Analyst', 'Technical Support Analyst', 'IT Support Analyst',
      'Application Support Analyst', 'Help Desk Analyst', 'IT Service Desk Analyst', 'Analyst Relations Manager',
      // "Business Analyst" says nothing about the subject until a team or a department does
      'Business Analyst', 'Senior Business Analyst', 'Business Process Analyst', 'Business Analyst - Finance',
      'Analyst, Financial Planning & Analysis', 'Analyst, FP&A - Technology', 'Analyst, IT Finance',
      // Live boards, December 2026: a tech-sounding word that is not the subject
      'Financial Reporting & Technical Accounting Sr Analyst', 'Technology Controls Analyst', 'SOX IT Analyst',
      'Controls Testing IT Senior Analyst', 'Insider Threat Analyst', 'Gaming Threat Intelligence Analyst',
      'Industrial Security Analyst (MDSO)', 'Sr. Platform Integrity Analyst (Starlink)',
      '2027 Early Career Test & Evaluation Operations Analyst', 'Coordinator, Global Security Access Control Analyst',
      'Lead Analyst - Forecasting, Strategic Finance & Analytics', 'Senior Analyst, Credit Bureau Data Furnishing',
      'Technical Operations Analyst, User Safety & Risk Operations'
    ]) {
      assert.equal(isTechRole({ title }), false, title)
    }
  })

  test('judges a bare business analyst by its departments', () => {
    assert.equal(isTechRole({ title: 'Business Analyst', departments: ['Information Technology'] }), true)
    assert.equal(isTechRole({ title: 'Senior Business Analyst', departments: ['IT', null] }), true)
    assert.equal(isTechRole({ title: 'Business Analyst', departments: ['Engineering'] }), true)
    assert.equal(isTechRole({ title: 'Business Analyst', departments: ['Finance'] }), false)
    assert.equal(isTechRole({ title: 'Business Analyst', departments: ['Operations', 'Make it happen'] }), false)
    assert.equal(isTechRole({ title: 'Business Analyst - Finance', departments: ['Technology'] }), false)
    assert.equal(isTechRole({ title: 'Financial Analyst', departments: ['Engineering'] }), false)
  })

  test('keeps a systems or data analyst in a sales or finance department, but not a QA analyst in support', () => {
    assert.equal(isTechRole({ title: 'Business Systems Analyst', departments: ['Finance', 'G&A'] }), true)
    assert.equal(isTechRole({ title: 'Salesforce Analyst', departments: ['Sales'] }), true)
    assert.equal(isTechRole({ title: 'Customer Data Analyst', departments: ['Customer Success'] }), true)
    assert.equal(isTechRole({ title: 'QA Analyst', departments: ['Customer Support'] }), false)
    assert.equal(isTechRole({ title: 'QA Analyst', departments: ['Engineering'] }), true)
    assert.equal(isTechRole({ title: 'Software QA Analyst', departments: ['Support'] }), true)
    // The sales and finance roles themselves stay out
    assert.equal(isTechRole({ title: 'Sales Analyst', departments: ['Sales'] }), false)
    assert.equal(isTechRole({ title: 'Financial Analyst', departments: ['Finance'] }), false)
  })
})

describe('usdYearlySalary', () => {
  test('keeps a yearly range in dollars', () => {
    assert.deepEqual(usdYearlySalary(150000, '189,000'), { salaryMin: 150000, salaryMax: 189000, currency: 'USD' })
    assert.deepEqual(usdYearlySalary(150000, null, 'usd'), { salaryMin: 150000, salaryMax: null, currency: 'USD' })
  })

  test('drops hourly rates, other currencies and ranges that cannot be right', () => {
    const none = { salaryMin: null, salaryMax: null, currency: 'USD' }
    assert.deepEqual(usdYearlySalary(45, 60), none)
    assert.deepEqual(usdYearlySalary(949500, 1502000, 'NOK'), none)
    assert.deepEqual(usdYearlySalary(200000, 100000), none)
    assert.deepEqual(usdYearlySalary(32000, 485000), none)
    assert.deepEqual(usdYearlySalary(152405, 179300152), { salaryMin: 152405, salaryMax: null, currency: 'USD' })
  })
})
