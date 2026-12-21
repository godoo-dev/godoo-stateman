#!/usr/bin/env python3
"""Compile-only bytecode and name verifier for Odoo ``safe_eval`` snippets.

Reads ``{"items": [{"externalId", "field", "mode", "source"}], "odooMajor": 18|19}``
as JSON on stdin and writes ``{"pythonVersion", "diagnostics"}`` as JSON on stdout.
Snippets are only compiled and disassembled: they are never executed, evaluated
or imported. Uses the standard library only.

See atlas:base/safe-eval-bytecode and atlas:base/safe-eval-dunder-names.
"""
import dis
import json
import sys
from opcode import opmap, opname
from types import CodeType

MAX_INPUT_BYTES = 64 * 1024 * 1024

_UNSAFE_ATTRIBUTES = frozenset([
    'f_builtins', 'f_code', 'f_globals', 'f_locals', 'f_generator',
    'func_code', 'func_globals',
    'co_code', '_co_code_adaptive',
    'mro',
    'tb_frame',
    'gi_code', 'gi_frame', 'gi_yieldfrom',
    'cr_await', 'cr_code', 'cr_frame',
    'ag_await', 'ag_code', 'ag_frame',
])


def _opcodes(names):
    # Names unknown to the running interpreter are skipped, as upstream does.
    return {opmap[n] for n in names if n in opmap}


# The 18.0 and 19.0 opcode tables are identical; they are resolved against the
# running interpreter's opmap.
_BLACKLIST = _opcodes([
    'IMPORT_STAR', 'IMPORT_NAME', 'IMPORT_FROM',
    'STORE_ATTR', 'DELETE_ATTR',
    'STORE_GLOBAL', 'DELETE_GLOBAL',
])

_CONST_OPCODES = _opcodes([
    'POP_TOP', 'ROT_TWO', 'ROT_THREE', 'ROT_FOUR', 'DUP_TOP', 'DUP_TOP_TWO',
    'LOAD_CONST', 'RETURN_VALUE',
    'BUILD_LIST', 'BUILD_MAP', 'BUILD_TUPLE', 'BUILD_SET', 'BUILD_CONST_KEY_MAP',
    'LIST_EXTEND', 'SET_UPDATE',
    'COPY', 'SWAP', 'RESUME', 'RETURN_CONST', 'TO_BOOL', 'LOAD_SMALL_INT',
]) - _BLACKLIST

_OPERATIONS = [
    'POWER', 'MULTIPLY', 'FLOOR_DIVIDE', 'TRUE_DIVIDE', 'MODULO', 'ADD',
    'SUBTRACT', 'LSHIFT', 'RSHIFT', 'AND', 'XOR', 'OR',
]

_EXPR_OPCODES = _CONST_OPCODES | (_opcodes([
    'UNARY_POSITIVE', 'UNARY_NEGATIVE', 'UNARY_NOT', 'UNARY_INVERT',
    *('BINARY_' + op for op in _OPERATIONS), 'BINARY_SUBSCR',
    *('INPLACE_' + op for op in _OPERATIONS),
    'BUILD_SLICE',
    'LIST_APPEND', 'MAP_ADD', 'SET_ADD',
    'COMPARE_OP', 'IS_OP', 'CONTAINS_OP',
    'DICT_MERGE', 'DICT_UPDATE',
    'GEN_START', 'BINARY_OP', 'BINARY_SLICE',
]) - _BLACKLIST)

_SAFE_OPCODES = _EXPR_OPCODES | (_opcodes([
    'POP_BLOCK', 'POP_EXCEPT',
    'SETUP_LOOP', 'SETUP_EXCEPT', 'BREAK_LOOP', 'CONTINUE_LOOP',
    'EXTENDED_ARG',
    'MAKE_FUNCTION', 'CALL_FUNCTION', 'CALL_FUNCTION_KW', 'CALL_FUNCTION_EX',
    'CALL_METHOD', 'LOAD_METHOD',
    'GET_ITER', 'FOR_ITER', 'YIELD_VALUE',
    'JUMP_FORWARD', 'JUMP_ABSOLUTE', 'JUMP_BACKWARD',
    'JUMP_IF_FALSE_OR_POP', 'JUMP_IF_TRUE_OR_POP', 'POP_JUMP_IF_FALSE', 'POP_JUMP_IF_TRUE',
    'SETUP_FINALLY', 'END_FINALLY',
    'BEGIN_FINALLY', 'CALL_FINALLY', 'POP_FINALLY',
    'RAISE_VARARGS', 'LOAD_NAME', 'STORE_NAME', 'DELETE_NAME', 'LOAD_ATTR',
    'LOAD_FAST', 'STORE_FAST', 'DELETE_FAST', 'UNPACK_SEQUENCE',
    'STORE_SUBSCR',
    'LOAD_GLOBAL',
    'RERAISE', 'JUMP_IF_NOT_EXC_MATCH',
    'PUSH_NULL', 'PRECALL', 'CALL', 'KW_NAMES',
    'POP_JUMP_FORWARD_IF_FALSE', 'POP_JUMP_FORWARD_IF_TRUE',
    'POP_JUMP_BACKWARD_IF_FALSE', 'POP_JUMP_BACKWARD_IF_TRUE',
    'POP_JUMP_FORWARD_IF_NONE', 'POP_JUMP_BACKWARD_IF_NONE',
    'POP_JUMP_FORWARD_IF_NOT_NONE', 'POP_JUMP_BACKWARD_IF_NOT_NONE',
    'CHECK_EXC_MATCH',
    'RETURN_GENERATOR', 'PUSH_EXC_INFO', 'NOP',
    'FORMAT_VALUE', 'BUILD_STRING',
    'END_FOR', 'LOAD_FAST_AND_CLEAR', 'LOAD_FAST_CHECK',
    'POP_JUMP_IF_NOT_NONE', 'POP_JUMP_IF_NONE',
    'CALL_INTRINSIC_1', 'STORE_SLICE',
    'CALL_KW', 'LOAD_FAST_LOAD_FAST',
    'STORE_FAST_STORE_FAST', 'STORE_FAST_LOAD_FAST',
    'CONVERT_VALUE', 'FORMAT_SIMPLE', 'FORMAT_WITH_SPEC',
    'SET_FUNCTION_ATTRIBUTE',
    'LOAD_FAST_BORROW', 'LOAD_FAST_BORROW_LOAD_FAST_BORROW',
    'POP_ITER', 'JUMP_BACKWARD_NO_INTERRUPT',
    'LOAD_COMMON_CONSTANT', 'NOT_TAKEN',
]) - _BLACKLIST)


def _diag(code, item, message, severity='error'):
    return {
        'code': code,
        'severity': severity,
        'externalId': item['externalId'],
        'field': item['field'],
        'message': message,
    }


def _code_objects(root):
    """Yield root and every nested code object, iteratively (no recursion limit)."""
    stack = [root]
    while stack:
        code = stack.pop()
        yield code
        for const in code.co_consts:
            if isinstance(const, CodeType):
                stack.append(const)


def _check(item, mode):
    diagnostics = []
    source = item['source']
    if mode == 'eval' or item.get('field') == 'code':
        source = source.strip()
    try:
        code_obj = compile(source, '<safe-eval>', mode)
    except (SyntaxError, RecursionError, MemoryError, ValueError, OverflowError) as error:
        return [_diag('SAFE_EVAL_SYNTAX', item, 'Cannot compile (%s): %s' % (type(error).__name__, error))]
    except Exception as error:  # compile must never turn into a silent pass
        return [_diag('SAFE_EVAL_SYNTAX', item, 'Cannot compile (%s): %s' % (type(error).__name__, error))]
    bad_names = set()
    bad_opcodes = set()
    try:
        for code in _code_objects(code_obj):
            for name in code.co_names:
                if '__' in name or name in _UNSAFE_ATTRIBUTES:
                    bad_names.add(name)
            for instruction in dis.get_instructions(code):
                if instruction.opcode not in _SAFE_OPCODES:
                    bad_opcodes.add(opname[instruction.opcode])
    except Exception as error:  # an unreadable code object is unverified, not valid
        return [_diag('SAFE_EVAL_SYNTAX', item, 'Cannot inspect bytecode (%s): %s' % (type(error).__name__, error))]
    if bad_opcodes:
        diagnostics.append(_diag('SAFE_EVAL_OPCODE', item, 'Forbidden opcode(s) for safe_eval: ' + ', '.join(sorted(bad_opcodes))))
    if bad_names:
        diagnostics.append(_diag('SAFE_EVAL_NAME', item, 'Forbidden name(s) for safe_eval: ' + ', '.join(sorted(bad_names))))
    return diagnostics


def _parse(raw):
    data = json.loads(raw)
    if not isinstance(data, dict) or not isinstance(data.get('items'), list):
        raise ValueError('items must be a list')
    if data.get('odooMajor') not in (18, 19):
        raise ValueError('odooMajor must be 18 or 19')
    for item in data['items']:
        if not isinstance(item, dict) or item.get('mode') not in ('exec', 'eval'):
            raise ValueError('each item needs mode "exec" or "eval"')
        if not all(isinstance(item.get(key), str) for key in ('externalId', 'field', 'source')):
            raise ValueError('each item needs string externalId, field and source')
    return data


def main():
    raw = sys.stdin.buffer.read(MAX_INPUT_BYTES + 1)
    if len(raw) > MAX_INPUT_BYTES:
        sys.stderr.write('input exceeds %d bytes\n' % MAX_INPUT_BYTES)
        return 2
    try:
        data = _parse(raw)
    except (ValueError, RecursionError, UnicodeDecodeError) as error:
        sys.stderr.write('invalid input: %s\n' % error)
        return 2
    diagnostics = []
    for item in data['items']:
        diagnostics.extend(_check(item, item['mode']))
    sys.stdout.write(json.dumps({'pythonVersion': '%d.%d' % sys.version_info[:2], 'diagnostics': diagnostics}))
    return 0


if __name__ == '__main__':
    sys.exit(main())
