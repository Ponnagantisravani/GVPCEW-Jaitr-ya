import test from 'node:test';
import assert from 'node:assert/strict';
import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { createServer } from 'vite';

const fourYearClasses = [
  { year_number: 1, section_name: 'A' }, { year_number: 1, section_name: 'B' },
  { year_number: 2, section_name: 'A' }, { year_number: 2, section_name: 'B' },
  { year_number: 3, section_name: 'A' }, { year_number: 3, section_name: 'B' },
  { year_number: 3, section_name: 'C' }, { year_number: 3, section_name: 'D' },
  { year_number: 4, section_name: 'A' }, { year_number: 4, section_name: 'B' },
];

const sampleRooms = [
  { id: 'r1', room_code: '104', room_name: '104', capacity: 60, active: true, facilities: { projector: true, smartBoard: true } },
  { id: 'r2', room_code: '116', room_name: '116', capacity: 60, active: true, facilities: {} },
  { id: 'r3', room_code: '215', room_name: '215', capacity: 60, active: true, facilities: {} },
  { id: 'r4', room_code: '221', room_name: '221', capacity: null, active: true, facilities: {} },
];

test('RoomsCompactTab renders Home classrooms by year layout matching reference image', async () => {
  const server = await createServer({ server: { middlewareMode: true }, appType: 'custom' });
  try {
    const { RoomsCompactTab } = await server.ssrLoadModule('/src/RoomsCompactTab.jsx');
    const html = renderToStaticMarkup(React.createElement(RoomsCompactTab, {
      classes: fourYearClasses,
      rooms: sampleRooms,
      home: { 1: [], 2: [], 3: ['r1', 'r2', 'r3', 'r4'], 4: [] },
      borrow: true,
      roomCountRule: 'all_assigned_rooms',
      saveState: 'saved',
    }));
    assert.match(html, /Home classrooms by year/);
    assert.match(html, /Allow a class to borrow a free room from another year/);
    assert.match(html, /YEAR III/);
    assert.match(html, /104/);
    assert.match(html, /60 seats/);
    assert.match(html, /seats not set/);
    assert.match(html, /Projector/);
    assert.match(html, /Smart board/);
    assert.match(html, /Add a room first/);
    assert.match(html, /Home classrooms are not set for Years I, II and IV/);
    assert.match(html, /Room count plan/);
    assert.match(html, /Use all assigned rooms/);
    assert.match(html, /All changes saved/);
    assert.doesNotMatch(html, /Save home classrooms/);
  } finally {
    await server.close();
  }
});

test('RoomsCompactTab shows red shortfall warning with one-click fix when n - 2 is too small', async () => {
  const server = await createServer({ server: { middlewareMode: true }, appType: 'custom' });
  try {
    const { RoomsCompactTab } = await server.ssrLoadModule('/src/RoomsCompactTab.jsx');
    const singleYearClasses = [
      { year_number: 3, section_name: 'A' }, { year_number: 3, section_name: 'B' },
      { year_number: 3, section_name: 'C' }, { year_number: 3, section_name: 'D' },
    ];
    const html = renderToStaticMarkup(React.createElement(RoomsCompactTab, {
      classes: singleYearClasses,
      rooms: sampleRooms,
      home: { 3: ['r1', 'r2', 'r3', 'r4'] },
      roomCountRule: 'n_minus_2',
      saveState: 'saved',
    }));
    assert.match(html, /Only 2 rooms, but at least 3 are needed/);
    assert.match(html, /Use all assigned rooms/);
  } finally {
    await server.close();
  }
});

test('RoomsCompactTab works dynamically with 7 sections (not hard-coded to A-D)', async () => {
  const server = await createServer({ server: { middlewareMode: true }, appType: 'custom' });
  try {
    const { RoomsCompactTab } = await server.ssrLoadModule('/src/RoomsCompactTab.jsx');
    const sevenSecClasses = ['A', 'B', 'C', 'D', 'E', 'F', 'G'].map(s => ({ year_number: 2, section_name: s }));
    const html = renderToStaticMarkup(React.createElement(RoomsCompactTab, {
      classes: sevenSecClasses,
      rooms: sampleRooms,
      home: { 2: ['r1', 'r2'] },
      roomCountRule: 'all_assigned_rooms',
    }));
    assert.match(html, /YEAR II/);
    assert.match(html, />G</);
  } finally {
    await server.close();
  }
});
