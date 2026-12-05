import assert from 'node:assert/strict';
import { test } from 'node:test';
import {
  gestureAxis, recentVelocity, sheetDismiss, sheetOffset, swipeOffset, swipeZone,
} from '../src/ui/gestures.ts';
import { keyboardCover } from '../src/ui/keyboard-inset.ts';

test('a gesture is decided only once it is clearly sideways or clearly vertical', () => {
  // Still a tap: inside the 10px slop either way.
  assert.equal(gestureAxis(0, 0), undefined);
  assert.equal(gestureAxis(9, 2), undefined);
  assert.equal(gestureAxis(-10, 0), undefined);
  // Sideways needs more than 10px and 1.5 times the vertical travel.
  assert.equal(gestureAxis(11, 0), 'x');
  assert.equal(gestureAxis(-30, 19), 'x');
  assert.equal(gestureAxis(30, 20), undefined, 'exactly 1.5 times is not clear yet');
  // Vertical wins as soon as the finger goes down or up more than sideways allows, so scrolling is never held back.
  assert.equal(gestureAxis(3, 11), 'y');
  assert.equal(gestureAxis(20, -15), 'y');
  assert.equal(gestureAxis(12, 9), undefined);
});

test('a row swipe left completes past 70% and starts work past 35%; right past 35% opens the menu', () => {
  const width = 358;
  assert.equal(swipeZone(0, width), undefined);
  assert.equal(swipeZone(-0.34 * width, width), undefined);
  assert.equal(swipeZone(-0.35 * width, width), 'half');
  assert.equal(swipeZone(-0.69 * width, width), 'half');
  assert.equal(swipeZone(-0.7 * width, width), 'full');
  assert.equal(swipeZone(-2 * width, width), 'full');
  assert.equal(swipeZone(0.34 * width, width), undefined);
  assert.equal(swipeZone(0.35 * width, width), 'move');
  assert.equal(swipeZone(width, width), 'move');
  // A row that has not been measured does nothing.
  assert.equal(swipeZone(-100, 0), undefined);
  assert.equal(swipeZone(-30, 100, { half: 0.2, full: 0.5, move: 0.2 }), 'half');
  // The row follows the finger, up to its width to the left and 60% of it to the right.
  assert.equal(swipeOffset(-50, width), -50);
  assert.equal(swipeOffset(-500, width), -width);
  assert.equal(swipeOffset(500, width), 0.6 * width);
});

test('a sheet closes past a quarter of its height or on a downward flick, and resists being pulled up', () => {
  assert.equal(sheetDismiss(139, 560, 0), false);
  assert.equal(sheetDismiss(140, 560, 0), true);
  assert.equal(sheetDismiss(40, 560, 0.2), false, 'a slow short drag springs back');
  assert.equal(sheetDismiss(40, 560, 0.6), true, 'a flick closes');
  assert.equal(sheetDismiss(10, 560, 2), false, 'a twitch is not a flick');
  assert.equal(sheetDismiss(-200, 560, 3), false, 'pulling up never closes');
  assert.equal(sheetOffset(80), 80);
  assert.ok(sheetOffset(-400) >= -12 && sheetOffset(-400) < 0);
  // Speed is over the last 100ms; a finger that stopped before letting go has none.
  assert.equal(recentVelocity([]), 0);
  assert.equal(recentVelocity([{ t: 0, v: 0 }, { t: 50, v: 25 }, { t: 100, v: 50 }]), 0.5);
  assert.equal(recentVelocity([{ t: 0, v: 0 }, { t: 100, v: 80 }, { t: 400, v: 80 }]), 0);
});

test('the keyboard cover is what the visual viewport loses at the bottom, and nothing while zoomed', () => {
  assert.equal(keyboardCover(844, { height: 844, offsetTop: 0, scale: 1 }), 0);
  assert.equal(keyboardCover(844, { height: 504, offsetTop: 0, scale: 1 }), 340);
  // The browser scrolled the visual viewport 120px down to the focused field: lifting a bottom-docked element by 220px
  // puts it at the visible bottom edge, just above the keyboard.
  assert.equal(keyboardCover(844, { height: 504, offsetTop: 120, scale: 1 }), 220);
  // Zoomed in, the visual viewport is smaller without any keyboard.
  assert.equal(keyboardCover(844, { height: 422, offsetTop: 0, scale: 2 }), 0);
  // A page the keyboard resized instead has nothing covered.
  assert.equal(keyboardCover(504, { height: 504, offsetTop: 0, scale: 1 }), 0);
});
