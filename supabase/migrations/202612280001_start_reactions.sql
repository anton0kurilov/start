-- Extend item.signal inside the existing learning epoch and receipt transaction.
begin;
alter function start_private.validate(text,text,jsonb) rename to validate_v1;
create function start_private.validate(k text, ident text, value jsonb)
returns void language plpgsql set search_path='' as $$
begin
    -- Preference events use exactly the same envelope as a dismissal.
    if k='event' and value->>'type' in ('like','item','topic','source','seen') then
        perform start_private.must(octet_length(value::text)<=32768);
        value:=value||jsonb_build_object('type','dismiss');
    end if;
    perform start_private.validate_v1(k,ident,value);
end $$;

alter function start_private.apply(uuid,jsonb,bigint,uuid) rename to apply_v1;
create function start_private.apply(u uuid, cmd jsonb, rev bigint, device uuid)
returns jsonb language plpgsql set search_path='' as $$
declare
    p jsonb:=cmd->'payload'; sig text:=p->>'signal'; item_key text; ident text;
    kinds text[]:=array['like','dismiss','item','topic','source','seen'];
    effects jsonb:='[]'; r start.records; value jsonb;
begin
    if cmd->>'type' is distinct from 'item.signal' or sig is null
        or (sig<>all(kinds) and sig<>'clear') then
        return start_private.apply_v1(u,cmd,rev,device);
    end if;
    item_key:=start_private.string(p,'itemKey',4096);
    ident:=start_private.item_id(item_key);
    perform start_private.must(jsonb_typeof(p->'recordedAt')='number'
        and (p->>'recordedAt')::bigint between 1 and 9007199254740991
        and jsonb_typeof(p->'snapshot')='object');
    if p->>'expectedReaction' is not null and not exists(
        select 1 from start.records where user_id=u and kind='event' and not deleted
        and data->>'itemKey'=item_key and data->>'type'=any(kinds)
        and data->>'type'=p->>'expectedReaction'
    ) then return effects; end if;
    -- Supersede the preference only. Clicks, reads and the historical CTR
    -- observation are facts and do not change when a preference is undone.
    for r in select * from start.records where user_id=u and kind='event'
        and not deleted and data->>'itemKey'=item_key and data->>'type'=any(kinds)
    loop
        effects:=effects||jsonb_build_array(start_private.put(u,'event',r.id,'{}',rev,true));
    end loop;
    if sig='dismiss' then
        return effects||start_private.apply_v1(u,cmd,rev,device);
    end if;
    select * into r from start.records where user_id=u and kind='feedback' and id=ident and not deleted;
    value:=jsonb_build_object('itemKey',item_key,'clicked',coalesce((r.data->>'clicked')::boolean,false),
        'dismissed',sig not in ('clear','like'));
    effects:=effects||jsonb_build_array(start_private.put(u,'feedback',ident,value,rev));
    if sig<>'clear' then
        value:=jsonb_build_object('type',sig,'itemKey',item_key,'recordedAt',p->'recordedAt','snapshot',p->'snapshot');
        perform start_private.validate('event',cmd->>'op_id',value);
        effects:=effects||jsonb_build_array(start_private.put(u,'event',cmd->>'op_id',value,rev));
    end if;
    return effects;
end $$;
revoke execute on function start_private.validate(text,text,jsonb),start_private.apply(uuid,jsonb,bigint,uuid) from public,anon,authenticated;
commit;
