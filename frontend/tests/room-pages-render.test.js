import test from 'node:test';
import assert from 'node:assert/strict';
import React from 'react';
import {renderToStaticMarkup} from 'react-dom/server';
import {createServer} from 'vite';

test('Rooms and Labs renders its setup panels when opened',async()=>{
 const server=await createServer({server:{middlewareMode:true},appType:'custom'});
 try{const {RoomsLabs}=await server.ssrLoadModule('/src/RoomsLabs.jsx');const html=renderToStaticMarkup(React.createElement(RoomsLabs));assert.match(html,/Rooms and Labs/);assert.match(html,/Loading room setup/);}
 finally{await server.close();}
});

test('Rooms and Labs opens the Labs tab while room setup loads',async()=>{
 const server=await createServer({server:{middlewareMode:true},appType:'custom'});
 try{const {RoomsLabs}=await server.ssrLoadModule('/src/RoomsLabs.jsx');const html=renderToStaticMarkup(React.createElement(RoomsLabs,{initialTab:'labs'}));assert.match(html,/aria-label="Rooms and Labs tabs"/);assert.match(html,/Labs/);assert.match(html,/Loading room setup/);}
 finally{await server.close();}
});

test('section room grid uses real class labels and includes Year I classes',async()=>{
 const server=await createServer({server:{middlewareMode:true},appType:'custom'});
 try{const {SectionRoomGrid}=await server.ssrLoadModule('/src/RoomsLabs.jsx');const html=renderToStaticMarkup(React.createElement(SectionRoomGrid,{classes:[{year_number:1,section_name:'AI-Blue',section_id:'s1'},{year_number:3,section_name:'C',section_id:'s3'}],rooms:[],sectionRooms:{},onChange:()=>{}}));assert.match(html,/AI-Blue/);assert.match(html,/>C</);assert.doesNotMatch(html,/Section 1/);}
 finally{await server.close();}
});

test('Room Allotment renders its weekly controls when opened',async()=>{
 const server=await createServer({server:{middlewareMode:true},appType:'custom'});
 try{const {RoomAllotment}=await server.ssrLoadModule('/src/RoomAllotment.jsx');const html=renderToStaticMarkup(React.createElement(RoomAllotment));assert.match(html,/Room Allotment/);assert.match(html,/Generate room allotment/);}
 finally{await server.close();}
});
