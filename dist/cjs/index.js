'use strict';

var _extends = require('@babel/runtime/helpers/extends');
var React = require('react');
var fiber = require('@react-three/fiber');
var mitt = require('mitt');

const EVENTS = {
  onClick: ['click', false],
  onContextMenu: ['contextmenu', false],
  onDoubleClick: ['dblclick', false],
  onWheel: ['wheel', true],
  onPointerDown: ['pointerdown', true],
  onPointerUp: ['pointerup', true],
  onPointerLeave: ['pointerleave', true],
  onPointerMove: ['pointermove', true],
  onPointerCancel: ['pointercancel', true],
  onLostPointerCapture: ['lostpointercapture', true]
};
function createPointerEvents(emitter) {
  return store => {
    const {
      handlePointer
    } = fiber.createEvents(store);
    return {
      priority: 1,
      enabled: true,
      compute(event, state) {
        // https://github.com/pmndrs/react-three-fiber/pull/782
        // Events trigger outside of canvas when moved, use offsetX/Y by default and allow overrides
        state.pointer.set(event.offsetX / state.size.width * 2 - 1, -(event.offsetY / state.size.height) * 2 + 1);
        state.raycaster.setFromCamera(state.pointer, state.camera);
      },
      connected: undefined,
      handlers: Object.keys(EVENTS).reduce((acc, key) => ({
        ...acc,
        [key]: handlePointer(key)
      }), {}),
      connect: target => {
        const {
          set,
          events
        } = store.getState();
        events.disconnect?.();
        set(state => ({
          events: {
            ...state.events,
            connected: target
          }
        }));
        Object.entries(events?.handlers ?? []).forEach(([name, event]) => {
          const [eventName] = EVENTS[name];
          emitter.on(eventName, event);
        });
      },
      disconnect: () => {
        const {
          set,
          events
        } = store.getState();
        if (events.connected) {
          Object.entries(events.handlers ?? []).forEach(([name, event]) => {
            const [eventName] = EVENTS[name];
            emitter.off(eventName, event);
          });
          set(state => ({
            events: {
              ...state.events,
              connected: undefined
            }
          }));
        }
      }
    };
  };
}

function isRefObject(ref) {
  return ref && ref.current !== undefined;
}
function Canvas({
  eventSource,
  worker,
  fallback,
  style,
  className,
  id,
  pointerLock,
  ...props
}) {
  const [shouldFallback, setFallback] = React.useState(false);
  const canvasRef = React.useRef(null);
  const hasTransferredToOffscreen = React.useRef(false);
  React.useEffect(() => {
    if (!worker) return;
    const canvas = canvasRef.current;
    try {
      if (!hasTransferredToOffscreen.current) {
        const offscreen = canvasRef.current.transferControlToOffscreen();
        hasTransferredToOffscreen.current = true;
        worker.postMessage({
          type: 'init',
          payload: {
            props,
            drawingSurface: offscreen,
            width: canvas.clientWidth,
            height: canvas.clientHeight,
            top: canvas.offsetTop,
            left: canvas.offsetLeft,
            pixelRatio: window.devicePixelRatio
          }
        }, [offscreen]);
      }
    } catch (e) {
      // Browser doesn't support offscreen canvas at all
      setFallback(true);
      return;
    }
    worker.onmessage = e => {
      if (e.data.type === 'error') {
        // Worker failed to initialize
        setFallback(true);
      }
    };
    const currentEventSource = isRefObject(eventSource) ? eventSource.current : eventSource || canvas;

    // Store handlers for cleanup — inline arrow functions can't be removed by removeEventListener
    const eventHandlers = [];
    Object.values(EVENTS).forEach(([eventName, passive]) => {
      const handler = event => {
        // Prevent default for all non-passive events
        if (!passive) event.preventDefault();
        // Capture pointer automatically on pointer down
        if (eventName === 'pointerdown') {
          try {
            event.target.setPointerCapture(event.pointerId);
          } catch {
            // Silently ignore — can fail during fullscreen transitions,
            // pointer lock state changes, or DOM restructuring.
            // Pointer capture is non-critical for scene interaction.
          }
        } else if (eventName === 'pointerup') {
          try {
            event.target.releasePointerCapture(event.pointerId);
          } catch {
            // Same as above
          }
        }
        worker.postMessage({
          type: 'dom_events',
          payload: {
            eventName,
            deltaX: event.deltaX,
            deltaY: event.deltaY,
            pointerId: event.pointerId,
            pointerType: event.pointerType,
            button: event.button,
            buttons: event.buttons,
            altKey: event.altKey,
            ctrlKey: event.ctrlKey,
            metaKey: event.metaKey,
            shiftKey: event.shiftKey,
            movementX: event.movementX,
            movementY: event.movementY,
            clientX: event.clientX,
            clientY: event.clientY,
            offsetX: event.offsetX,
            offsetY: event.offsetY,
            pageX: event.pageX,
            pageY: event.pageY,
            x: event.x,
            y: event.y
          }
        });
      };
      currentEventSource.addEventListener(eventName, handler, {
        passive
      });
      eventHandlers.push([eventName, handler]);
    });

    // Send resize message to worker with current dimensions
    const sendResize = () => {
      const width = currentEventSource.clientWidth;
      const height = currentEventSource.clientHeight;
      if (width > 0 && height > 0) {
        worker.postMessage({
          type: 'resize',
          payload: {
            width,
            height,
            top: currentEventSource.offsetTop,
            left: currentEventSource.offsetLeft
          }
        });
      }
    };

    // ResizeObserver covers container resize: sidebar toggles, panel resizes, window resize
    const resizeObserver = new ResizeObserver(entries => {
      if (!entries.length) return;
      sendResize();
    });
    resizeObserver.observe(currentEventSource);

    // Fullscreen transitions may not trigger ResizeObserver reliably —
    // layout recalc happens asynchronously after fullscreenchange.
    // Explicitly send resize with a small delay to ensure dimensions are settled.
    const handleFullscreenChange = () => {
      // Immediate attempt
      sendResize();
      // Delayed attempt — layout may not have settled yet
      setTimeout(sendResize, 100);
      setTimeout(sendResize, 300);
    };
    document.addEventListener('fullscreenchange', handleFullscreenChange);

    // Keyboard events (attached to window)
    const handleKeyDown = event => {
      worker.postMessage({
        type: 'dom_events',
        payload: {
          eventName: 'keydown',
          key: event.key,
          code: event.code,
          repeat: event.repeat,
          altKey: event.altKey,
          ctrlKey: event.ctrlKey,
          metaKey: event.metaKey,
          shiftKey: event.shiftKey
        }
      });
    };
    const handleKeyUp = event => {
      worker.postMessage({
        type: 'dom_events',
        payload: {
          eventName: 'keyup',
          key: event.key,
          code: event.code,
          altKey: event.altKey,
          ctrlKey: event.ctrlKey,
          metaKey: event.metaKey,
          shiftKey: event.shiftKey
        }
      });
    };
    const handleBlur = () => {
      worker.postMessage({
        type: 'dom_events',
        payload: {
          eventName: 'blur'
        }
      });
    };
    window.addEventListener('keydown', handleKeyDown);
    window.addEventListener('keyup', handleKeyUp);
    window.addEventListener('blur', handleBlur);

    // Pointer lock events (attached to document)
    const handlePointerLockChange = () => {
      worker.postMessage({
        type: 'dom_events',
        payload: {
          eventName: 'pointerlockchange',
          locked: document.pointerLockElement === canvas
        }
      });
    };
    const handlePointerLockError = () => {
      worker.postMessage({
        type: 'dom_events',
        payload: {
          eventName: 'pointerlockerror'
        }
      });
    };
    document.addEventListener('pointerlockchange', handlePointerLockChange);
    document.addEventListener('pointerlockerror', handlePointerLockError);
    return () => {
      // Clean up EVENTS listeners (pointer, click, wheel, etc.)
      eventHandlers.forEach(([eventName, handler]) => {
        currentEventSource.removeEventListener(eventName, handler);
      });
      // Clean up ResizeObserver and fullscreen listener
      resizeObserver.disconnect();
      document.removeEventListener('fullscreenchange', handleFullscreenChange);
      window.removeEventListener('keydown', handleKeyDown);
      window.removeEventListener('keyup', handleKeyUp);
      window.removeEventListener('blur', handleBlur);
      document.removeEventListener('pointerlockchange', handlePointerLockChange);
      document.removeEventListener('pointerlockerror', handlePointerLockError);
    };
  }, [worker]);

  // Request pointer lock on click (if enabled). A separate effect: the host may toggle `pointerLock` often
  // (for example while its in-scene UI owns the pointer), and that must not re-subscribe the event
  // forwarding, the resize observer or the worker channel above.
  React.useEffect(() => {
    if (!worker || !pointerLock || shouldFallback) return;
    const canvas = canvasRef.current;
    const handlePointerLockClick = () => canvas.requestPointerLock();
    canvas.addEventListener('click', handlePointerLockClick);
    return () => {
      canvas.removeEventListener('click', handlePointerLockClick);
    };
  }, [worker, pointerLock, shouldFallback]);
  return shouldFallback ? /*#__PURE__*/React.createElement(fiber.Canvas, _extends({
    id: id,
    className: className,
    style: style
  }, props), fallback) : /*#__PURE__*/React.createElement("canvas", {
    id: id,
    className: className,
    style: {
      position: 'relative',
      width: '100%',
      height: '100%',
      overflow: 'hidden',
      display: 'block',
      ...style
    },
    ref: canvasRef
  });
}

/**
 * Keyboard state manager for worker context
 */

const keyboardState = new Map();
const listeners$1 = new Set();

/**
 * Handle keyboard event from main thread
 * @internal
 */
function handleKeyboardEvent(payload) {
  if (payload.eventName === 'blur') {
    keyboardState.clear();
    return;
  }
  if (!payload.code) return;
  const pressed = payload.eventName === 'keydown';

  // Skip repeat events for keydown
  if (pressed && payload.repeat) return;
  const current = keyboardState.get(payload.code) ?? false;
  if (current !== pressed) {
    keyboardState.set(payload.code, pressed);
    listeners$1.forEach(handler => {
      handler({
        key: payload.key ?? '',
        code: payload.code,
        pressed
      });
    });
  }
}

/**
 * Check if a specific key is currently pressed
 * @param code - KeyboardEvent.code (e.g., 'KeyW', 'Space', 'ShiftLeft')
 */
function isKeyPressed(code) {
  return keyboardState.get(code) ?? false;
}

/**
 * Get keyboard state for common game controls
 */
function getKeyboardState() {
  return {
    forward: isKeyPressed('KeyW') || isKeyPressed('ArrowUp'),
    backward: isKeyPressed('KeyS') || isKeyPressed('ArrowDown'),
    left: isKeyPressed('KeyA') || isKeyPressed('ArrowLeft'),
    right: isKeyPressed('KeyD') || isKeyPressed('ArrowRight'),
    jump: isKeyPressed('Space'),
    shift: isKeyPressed('ShiftLeft') || isKeyPressed('ShiftRight')
  };
}

/**
 * Subscribe to keyboard events
 * @returns Unsubscribe function
 */
function onKeyboardEvent(handler) {
  listeners$1.add(handler);
  return () => listeners$1.delete(handler);
}

/**
 * React hook for keyboard state (use in useFrame)
 */
function useKeyboard() {
  return getKeyboardState;
}

/**
 * Pointer lock state manager for worker context
 */

let pointerLocked = false;
let accumulatedMovementX = 0;
let accumulatedMovementY = 0;
const listeners = new Set();

/**
 * Handle pointer lock events from main thread
 * @internal
 */
function handlePointerLockEvent(payload) {
  if (payload.eventName === 'pointerlockchange') {
    const wasLocked = pointerLocked;
    pointerLocked = payload.locked ?? false;
    if (!pointerLocked) {
      accumulatedMovementX = 0;
      accumulatedMovementY = 0;
    }
    if (wasLocked !== pointerLocked) {
      listeners.forEach(handler => handler(pointerLocked));
    }
  }
}

/**
 * Handle mouse movement (called from pointermove)
 * @internal
 */
function handleMouseMovement(movementX, movementY) {
  if (pointerLocked) {
    accumulatedMovementX += movementX;
    accumulatedMovementY += movementY;
  }
}

/**
 * Check if pointer is currently locked
 */
function isPointerLocked() {
  return pointerLocked;
}

/**
 * Consume accumulated mouse delta since last call
 */
function consumeMouseDelta() {
  const delta = {
    x: accumulatedMovementX,
    y: accumulatedMovementY
  };
  accumulatedMovementX = 0;
  accumulatedMovementY = 0;
  return delta;
}

/**
 * Subscribe to pointer lock state changes
 * @returns Unsubscribe function
 */
function onPointerLockChange(handler) {
  listeners.add(handler);
  return () => listeners.delete(handler);
}

/// <reference lib="webworker" />


// Worker global scope with shims for three.js

// eslint-disable-next-line @typescript-eslint/no-explicit-any

function render(children, renderer = 'webgl') {
  let root;
  let dpr = [1, 2];
  let size = {
    width: 0,
    height: 0,
    top: 0,
    left: 0
  };
  // Configuration received with the init message. root.configure() applies the whole configuration
  // on every call and resets omitted props to their defaults (e.g. shadows → false), so every later
  // configure call re-passes it, as react-three-fiber's own Canvas does on every size change.
  let configuration = {};
  let initializing = false;
  // The shimmed canvas every forwarded DOM event is dispatched to (see handleEvents)
  let eventTarget;
  const emitter = mitt();
  const handleInit = async payload => {
    initializing = true;
    const {
      props: rawProps,
      drawingSurface: canvas,
      width: rawWidth,
      top,
      left,
      height: rawHeight,
      pixelRatio
    } = payload;
    const {
      onCreated: userOnCreated,
      ...props
    } = rawProps || {};
    // gl, events and scene are created once in the worker; size and dpr are tracked separately
    configuration = {
      ...props
    };
    for (const key of ['gl', 'events', 'scene', 'size', 'dpr']) delete configuration[key];

    // WebGPU requires integer dimensions, ensure they're at least 1
    const width = Math.max(1, Math.floor(rawWidth));
    const height = Math.max(1, Math.floor(rawHeight));
    try {
      // Unmount root if already mounted
      if (root) {
        root.unmount();
      }

      // Shim the canvas into a fake window/document
      Object.assign(canvas, {
        pageXOffset: left,
        pageYOffset: top,
        clientLeft: left,
        clientTop: top,
        clientWidth: width,
        clientHeight: height,
        style: {
          touchAction: 'none'
        },
        ownerDocument: canvas,
        documentElement: canvas,
        getBoundingClientRect() {
          return size;
        },
        setAttribute() {},
        setPointerCapture() {},
        releasePointerCapture() {},
        addEventListener(event, callback) {
          emitter.on(event, callback);
        },
        removeEventListener(event, callback) {
          emitter.off(event, callback);
        }
      });
      eventTarget = canvas;
      // Set canvas dimensions before creating WebGPU context
      canvas.width = width * Math.min(Math.max(1, pixelRatio), 2);
      canvas.height = height * Math.min(Math.max(1, pixelRatio), 2);

      // Configure root (await for async gl factory support, e.g. WebGPU)
      const {
        createRenderer,
        THREE
      } = renderer === 'webgpu' ? await Promise.resolve().then(function () { return require('./webgpu.js'); }) : await Promise.resolve().then(function () { return require('./webgl.js'); });

      // Create react-three-fiber root
      root = fiber.createRoot(canvas);

      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      fiber.extend(THREE);

      // Shim ImageLoader for worker environment
      // eslint-disable-next-line @typescript-eslint/ban-ts-comment
      // @ts-ignore
      THREE.ImageLoader.prototype.load = function (url, onLoad, onProgress, onError) {
        if (this.path !== undefined) url = this.path + url;
        url = this.manager.resolveURL(url);
        const scope = this;
        const cached = THREE.Cache.get(url);
        if (cached !== undefined) {
          scope.manager.itemStart(url);
          if (onLoad) onLoad(cached);
          scope.manager.itemEnd(url);
          return cached;
        }
        fetch(url).then(res => res.blob()).then(res => createImageBitmap(res, {
          premultiplyAlpha: 'none',
          colorSpaceConversion: 'none'
        })).then(bitmap => {
          THREE.Cache.add(url, bitmap);
          if (onLoad) onLoad(bitmap);
          scope.manager.itemEnd(url);
        }).catch(onError);
        return {};
      };
      await root.configure({
        ...(renderer === 'webgpu' ? {
          gl: () => createRenderer(canvas, props.gl)
        } : {}),
        events: createPointerEvents(emitter),
        size: size = {
          width,
          height,
          top,
          left
        },
        dpr: dpr = Math.min(Math.max(1, pixelRatio), 2),
        ...props,
        onCreated: state => {
          // console.log('render.ts: renderer =', state.gl.constructor.name)

          if (props.eventPrefix) {
            state.setEvents({
              compute: (event, state) => {
                const x = event[props.eventPrefix + 'X'];
                const y = event[props.eventPrefix + 'Y'];
                state.pointer.set(x / state.size.width * 2 - 1, -(y / state.size.height) * 2 + 1);
                state.raycaster.setFromCamera(state.pointer, state.camera);
              }
            });
          }
          userOnCreated?.(state);
        }
      });

      // Render children once
      await root.render(children);
    } catch (e) {
      postMessage({
        type: 'error',
        payload: e?.message,
        stack: e?.stack
      });
    }
    initializing = false;

    // Shim window to the canvas from here on
    self.window = canvas;
  };
  const handleResize = ({
    width,
    height,
    top,
    left
  }) => {
    if (!root || initializing) return;
    root.configure({
      ...configuration,
      size: size = {
        width,
        height,
        top,
        left
      },
      dpr
    });
  };
  const handleEvents = payload => {
    const {
      eventName
    } = payload;

    // Keyboard events
    if (eventName === 'keydown' || eventName === 'keyup' || eventName === 'blur') {
      handleKeyboardEvent(payload);
      return;
    }

    // Pointer lock events
    if (eventName === 'pointerlockchange' || eventName === 'pointerlockerror') {
      handlePointerLockEvent(payload);
      return;
    }

    // Accumulate mouse movement for pointer lock
    if (eventName === 'pointermove' && payload.movementX !== undefined) {
      handleMouseMovement(payload.movementX, payload.movementY);
    }

    // Emit to r3f event system. A DOM event carries its target, and r3f calls event.target.setPointerCapture()
    // when a scene object captures the pointer; the target cannot be posted to the worker, so the shimmed
    // canvas (its capture methods are no-ops, the main thread already captures the pointer) stands in for it.
    emitter.emit(eventName, {
      ...payload,
      target: eventTarget,
      preventDefault() {},
      stopPropagation() {}
    });
  };
  const handleProps = payload => {
    // Only dpr is updated after init. The configuration received with init is re-passed with it,
    // because omitted props would be reset to their defaults. gl is never re-passed: for WebGPU,
    // passing a renderer config again would make r3f try to create a WebGLRenderer.
    if (!root || initializing) return;
    if (payload.dpr) {
      dpr = payload.dpr;
      root.configure({
        ...configuration,
        size,
        dpr
      });
    }
  };
  const handlerMap = {
    resize: handleResize,
    init: handleInit,
    dom_events: handleEvents,
    props: handleProps
  };
  self.onmessage = event => {
    const {
      type,
      payload
    } = event.data;
    const handler = handlerMap[type];
    if (handler) handler(payload);
  };

  // Shims for web offscreen canvas
  // @ts-ignore
  self.window = {};
  // @ts-ignore
  self.document = {};
  // @ts-ignore
  self.Image = class {
    height = 1;
    width = 1;
    set onload(callback) {
      callback(true);
    }
  };
}

exports.Canvas = Canvas;
exports.consumeMouseDelta = consumeMouseDelta;
exports.getKeyboardState = getKeyboardState;
exports.isKeyPressed = isKeyPressed;
exports.isPointerLocked = isPointerLocked;
exports.onKeyboardEvent = onKeyboardEvent;
exports.onPointerLockChange = onPointerLockChange;
exports.render = render;
exports.useKeyboard = useKeyboard;
